create extension if not exists vector with schema public;

-- Learned 256-dim embeddings stored separately from legacy 128-dim hash vectors in document_fragments.
-- Preserves existing documents, document_fragments, ordinal, and legacy embedding column during rollout.
create table if not exists document_fragment_embeddings (
  document_id uuid not null,
  ordinal integer not null,
  model_key text not null,
  embedding public.vector(256) not null,
  created_at timestamptz not null default now(),
  primary key (document_id, ordinal, model_key),
  foreign key (document_id, ordinal) references document_fragments(document_id, ordinal) on delete cascade
);

create index if not exists document_fragment_embeddings_model_doc
  on document_fragment_embeddings (model_key, document_id, ordinal);

-- Semantic indexing state & lease metadata on documents (separate from extracted text state).
alter table documents
  add column if not exists semantic_state text not null default 'not_requested',
  add column if not exists semantic_model_key text,
  add column if not exists semantic_attempts integer not null default 0,
  add column if not exists semantic_available_at timestamptz,
  add column if not exists semantic_lease_token uuid,
  add column if not exists semantic_lease_until timestamptz,
  add column if not exists semantic_error text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'documents_semantic_state_check'
      and conrelid = 'documents'::regclass
  ) then
    alter table documents
      add constraint documents_semantic_state_check
      check (semantic_state in ('not_requested', 'pending', 'processing', 'ready', 'failed'));
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'documents_semantic_attempts_check'
      and conrelid = 'documents'::regclass
  ) then
    alter table documents
      add constraint documents_semantic_attempts_check
      check (semantic_attempts >= 0);
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'documents_semantic_lease_check'
      and conrelid = 'documents'::regclass
  ) then
    alter table documents
      add constraint documents_semantic_lease_check
      check (
        (semantic_state = 'processing' and semantic_lease_token is not null and semantic_lease_until is not null)
        or (semantic_state <> 'processing' and semantic_lease_token is null and semantic_lease_until is null)
      );
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'documents_semantic_model_check'
      and conrelid = 'documents'::regclass
  ) then
    alter table documents
      add constraint documents_semantic_model_check
      check (
        semantic_state not in ('processing', 'ready')
        or (semantic_model_key is not null and length(trim(semantic_model_key)) > 0)
      );
  end if;
end
$$;

create index if not exists documents_semantic_claim
  on documents (semantic_available_at, created_at, id)
  where state = 'ready' and semantic_state = 'pending';

create index if not exists documents_semantic_lease
  on documents (semantic_lease_until, id)
  where state = 'ready' and semantic_state = 'processing';

create index if not exists documents_owner_semantic_state
  on documents (user_id, state, semantic_state, created_at desc, id desc);

-- Per-user explicit informed opt-in for external semantic embeddings (disabled by default).
create table if not exists user_embedding_settings (
  user_id uuid primary key references users(id) on delete cascade,
  enabled boolean not null default false,
  updated_at timestamptz not null default now()
);

-- Durable daily request/token/cost ledger for operator-bounded embedding spend caps.
create table if not exists embedding_usage_daily (
  day date not null,
  scope text not null,
  requests integer not null default 0 check (requests >= 0),
  estimated_tokens bigint not null default 0 check (estimated_tokens >= 0),
  estimated_cost_micros bigint not null default 0 check (estimated_cost_micros >= 0),
  updated_at timestamptz not null default now(),
  primary key (day, scope)
);
