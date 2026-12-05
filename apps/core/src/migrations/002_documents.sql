create extension if not exists vector with schema public;

create table documents (
  id uuid primary key,
  user_id uuid not null references users(id),
  name text not null,
  format text not null check (format in ('txt', 'md', 'pdf')),
  digest text not null,
  source bytea,
  state text not null default 'pending' check (state in ('pending', 'ready', 'failed')),
  created_at timestamptz not null default now(),
  unique (user_id, format, digest)
);
create index documents_pending on documents (created_at, id) where state = 'pending';

create table document_fragments (
  document_id uuid not null references documents(id) on delete cascade,
  ordinal integer not null,
  text text not null,
  embedding public.vector(128) not null,
  primary key (document_id, ordinal)
);
