alter table meetings add column evidence_revision bigint not null default 0;

create index evidence_event_feed on meeting_events (meeting_id, at desc, id desc)
  where type in ('utterance', 'request', 'answer');

create table evidence_review_jobs (
  meeting_id uuid primary key references meetings(id) on delete cascade,
  closed_at timestamptz not null,
  input_revision bigint not null,
  state text not null check (state in ('pending', 'ready', 'failed')),
  attempts integer not null default 0,
  available_at timestamptz not null default clock_timestamp(),
  lease_token uuid,
  lease_until timestamptz,
  result jsonb
);
create index evidence_review_pending on evidence_review_jobs (available_at, meeting_id) where state = 'pending';

-- An event insertion/deletion changes the snapshot even if it was outside the worker's bounded selection.
create function advance_evidence_event_revision() returns trigger language plpgsql as $$
begin
  update meetings m set evidence_revision = m.evidence_revision + 1
  where m.id in (select e.meeting_id from changed_events e where e.type in ('utterance', 'request', 'answer'));
  return null;
end;
$$;
create trigger evidence_event_insert after insert on meeting_events
  referencing new table as changed_events for each statement execute function advance_evidence_event_revision();
create trigger evidence_event_delete after delete on meeting_events
  referencing old table as changed_events for each statement execute function advance_evidence_event_revision();

create function advance_edited_evidence_revision() returns trigger language plpgsql as $$
begin
  update meetings m set evidence_revision = m.evidence_revision + 1
  where m.id in (
    select meeting_id from prior_events where type in ('utterance', 'request', 'answer')
    union select meeting_id from changed_events where type in ('utterance', 'request', 'answer')
  );
  return null;
end;
$$;
create trigger evidence_event_update after update on meeting_events
  referencing old table as prior_events new table as changed_events
  for each statement execute function advance_edited_evidence_revision();

create function advance_evidence_closure_revision() returns trigger language plpgsql as $$
begin
  new.evidence_revision := old.evidence_revision + 1;
  return new;
end;
$$;
create trigger evidence_closure_change before update of state, ended_at on meetings for each row
  when (old.state is distinct from new.state or old.ended_at is distinct from new.ended_at)
  execute function advance_evidence_closure_revision();

-- Do not keep old quotes after their source changes or is removed.
create function discard_evidence_result() returns trigger language plpgsql as $$
begin
  update evidence_review_jobs set state = 'failed', result = null, lease_token = null, lease_until = null
  where meeting_id = new.id and state <> 'failed';
  return null;
end;
$$;
create trigger evidence_revision_change after update on meetings for each row
  when (old.evidence_revision is distinct from new.evidence_revision)
  execute function discard_evidence_result();
