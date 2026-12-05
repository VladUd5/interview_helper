-- Additive only: legacy meetings keep NULL session metadata and remain readable.
alter table meetings add column session_snapshot jsonb;
alter table meetings add column context_revision text;
alter table meetings add column session_epoch bigint;
alter table meetings add column session_runtime_id uuid;

-- Result and effect commit together; no eviction/re-execution after a lost acknowledgement.
create table desktop_session_operations (
  user_id uuid not null references users(id),
  op_id uuid not null,
  kind text not null check (kind in ('start', 'end')),
  request_digest text not null,
  result jsonb not null,
  created_at timestamptz not null default now(),
  primary key (user_id, op_id)
);
