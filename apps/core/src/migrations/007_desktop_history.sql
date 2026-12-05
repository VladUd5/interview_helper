create table desktop_meeting_summaries (
  meeting_id uuid primary key references meetings(id) on delete cascade,
  closed_at timestamptz not null,
  event_count bigint not null,
  state text not null check (state in ('pending', 'ready', 'failed')),
  lease_token uuid,
  lease_until timestamptz,
  result text,
  check ((state = 'pending') = (lease_token is not null and lease_until is not null)),
  check ((state = 'ready') = (result is not null))
);

-- File storage is outside the transaction. The deleted history is inaccessible immediately;
-- this durable queue makes physical cleanup resumable if core stops after the commit.
create table desktop_history_file_deletions (meeting_id uuid primary key);
