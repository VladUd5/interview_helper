-- Index for meeting-scoped file lookups/deletions and avoid discarding evidence reviews on active meetings.
create index if not exists files_meeting_id_idx on files (meeting_id);

create or replace function discard_evidence_result() returns trigger language plpgsql as $$
begin
  -- Active meetings cannot have an evidence review yet; skip unnecessary DELETE/UPDATE on every live batch.
  if new.state = 'active' then
    return null;
  end if;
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
