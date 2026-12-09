alter table evidence_review_jobs
  drop constraint if exists evidence_review_jobs_state_check;

alter table evidence_review_jobs
  add constraint evidence_review_jobs_state_check
    check (state in ('pending', 'partial', 'ready', 'failed')),
  add constraint evidence_review_jobs_attempts_check
    check (attempts >= 0),
  add constraint evidence_review_jobs_lease_check
    check ((lease_token is null) = (lease_until is null)),
  add column review_version integer not null default 1 check (review_version in (1, 2)),
  add column processing_stage text not null default 'legacy'
    check (processing_stage in ('legacy', 'queued', 'chunking', 'synthesizing', 'partial', 'ready', 'failed')),
  add column total_eligible_events integer not null default 0 check (total_eligible_events >= 0),
  add column excluded_events integer not null default 0 check (excluded_events >= 0),
  add column planned_chunks integer not null default 0 check (planned_chunks >= 0),
  add column completed_chunks integer not null default 0 check (completed_chunks >= 0),
  add column covered_events integer not null default 0 check (covered_events >= 0),
  add column covered_segments integer not null default 0 check (covered_segments >= 0),
  add column total_segments integer not null default 0 check (total_segments >= 0),
  add column max_chunks_budget integer not null default 20 check (max_chunks_budget > 0),
  add column failure_code text;

create index evidence_event_feed_asc on meeting_events (meeting_id, at asc, id asc)
  where type in ('utterance', 'request', 'answer');

create table evidence_review_chunks (
  id uuid primary key default gen_random_uuid(),
  meeting_id uuid not null references evidence_review_jobs(meeting_id) on delete cascade,
  closed_at timestamptz not null,
  input_revision bigint not null,
  review_version integer not null default 2 check (review_version = 2),
  ordinal integer not null check (ordinal >= 0),
  start_at bigint not null,
  start_event_id text not null,
  start_segment_offset integer not null default 0 check (start_segment_offset >= 0),
  end_at bigint not null,
  end_event_id text not null,
  end_segment_offset integer not null default 0 check (end_segment_offset >= 0),
  event_count integer not null default 0 check (event_count >= 0),
  segment_count integer not null default 0 check (segment_count >= 0),
  state text not null check (state in ('pending', 'processing', 'ready', 'failed')),
  attempts integer not null default 0 check (attempts >= 0),
  available_at timestamptz not null default clock_timestamp(),
  lease_token uuid,
  lease_until timestamptz,
  result jsonb,
  failure_code text,
  unique (meeting_id, closed_at, input_revision, review_version, ordinal),
  check (
    (lease_token is null and lease_until is null and state <> 'processing')
    or (lease_token is not null and lease_until is not null and state = 'processing')
  )
);

create index evidence_review_chunks_pending
  on evidence_review_chunks (available_at, meeting_id, ordinal)
  where state = 'pending';

create index evidence_review_chunks_processing
  on evidence_review_chunks (lease_until, meeting_id, ordinal)
  where state = 'processing';

create table review_worker_heartbeats (
  worker_id text primary key check (length(worker_id) between 1 and 128),
  protocol_version integer not null check (protocol_version in (1, 2)),
  last_poll_at timestamptz not null default clock_timestamp(),
  model_status text not null check (model_status in ('verified', 'unknown', 'unavailable')),
  last_error text check (last_error is null or length(last_error) <= 128),
  updated_at timestamptz not null default clock_timestamp()
);

create index review_worker_heartbeats_fresh
  on review_worker_heartbeats (protocol_version, last_poll_at desc);

-- Do not keep old quotes or chunk progress after their source changes or is removed.
create or replace function discard_evidence_result() returns trigger language plpgsql as $$
begin
  delete from evidence_review_chunks where meeting_id = new.id;
  update evidence_review_jobs
  set state = 'failed',
      processing_stage = case when review_version = 1 then 'legacy' else 'failed' end,
      result = null,
      lease_token = null,
      lease_until = null,
      completed_chunks = 0,
      covered_events = 0,
      covered_segments = 0,
      failure_code = null
  where meeting_id = new.id
    and (state <> 'failed' or result is not null or lease_token is not null);
  return null;
end;
$$;
