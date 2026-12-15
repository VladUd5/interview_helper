alter table usage_reservations add column actual_input_tokens bigint check (actual_input_tokens >= 0);

alter table evidence_review_jobs add column usage_id uuid references usage_reservations(id) on delete set null;

-- One permit per outbound model invocation. A committed permit is charged even if its response
-- was lost: Core cannot know whether the worker dispatched after the commit.
create table evidence_review_provider_calls (
  meeting_id uuid not null references meetings(id) on delete cascade,
  usage_id uuid not null references usage_reservations(id) on delete cascade,
  lease_token uuid not null,
  call_index int not null check (call_index >= 0),
  stage_ordinal int not null check (stage_ordinal >= -2),
  model_key text not null,
  provider text not null,
  estimated_micros bigint not null check (estimated_micros > 0),
  actual_input_tokens bigint check (actual_input_tokens >= 0),
  actual_output_tokens bigint check (actual_output_tokens >= 0),
  created_at timestamptz not null,
  primary key (lease_token,call_index)
);
create index evidence_review_provider_calls_usage on evidence_review_provider_calls (usage_id);
