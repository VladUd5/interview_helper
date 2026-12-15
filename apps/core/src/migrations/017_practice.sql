alter table contexts add constraint contexts_id_owner unique (id, user_id);

create table job_goals (
  id uuid primary key,
  user_id uuid not null references users(id) on delete cascade,
  context_id uuid,
  title text not null check (length(btrim(title)) between 1 and 200),
  company text not null default '' check (length(company) <= 200),
  role text not null default '' check (length(role) <= 200),
  job_description text not null default '' check (length(job_description) <= 20000),
  language text not null check (language in ('ru','en')),
  stage text not null check (stage in ('recruiter','behavioral','technical','system_design')),
  scheduled_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  archived_at timestamptz,
  unique (id, user_id),
  foreign key (context_id, user_id) references contexts(id, user_id) on delete set null (context_id)
);
create index job_goals_owner_list on job_goals (user_id, created_at desc, id desc);

create table practice_sessions (
  id uuid primary key,
  user_id uuid not null references users(id) on delete cascade,
  goal_id uuid not null,
  goal_snapshot jsonb not null check (jsonb_typeof(goal_snapshot) = 'object' and octet_length(goal_snapshot::text) <= 130000),
  stage text not null check (stage in ('recruiter','behavioral','technical','system_design')),
  mode text not null default 'text' check (mode = 'text'),
  state text not null default 'active' check (state in ('active','completed','abandoned')),
  question_count smallint not null check (question_count between 3 and 10),
  request_id uuid not null,
  request_digest text not null check (length(request_digest) = 64),
  model_key text not null,
  model_provider text not null,
  model_name text not null,
  test_only boolean not null default false,
  version int not null default 1 check (version > 0),
  next_turn smallint not null default 1 check (next_turn between 1 and question_count),
  started_at timestamptz not null default clock_timestamp(),
  ended_at timestamptz,
  check ((state = 'active') = (ended_at is null)),
  unique (user_id, request_id),
  foreign key (goal_id, user_id) references job_goals(id, user_id) on delete cascade
);
create unique index practice_one_active on practice_sessions(user_id) where state = 'active';
create index practice_sessions_history on practice_sessions(user_id, started_at desc, id desc);
create index practice_sessions_by_goal on practice_sessions(user_id, goal_id, started_at desc, id desc);

create table practice_turns (
  id uuid primary key,
  session_id uuid not null references practice_sessions(id) on delete cascade,
  ordinal smallint not null check (ordinal between 1 and 10),
  question text check (length(btrim(question)) between 1 and 1200),
  topic text check (length(btrim(topic)) between 1 and 120),
  answer text check (length(btrim(answer)) between 1 and 6000),
  feedback jsonb check (jsonb_typeof(feedback) = 'object' and octet_length(feedback::text) <= 24000),
  score smallint check (score between 0 and 100),
  created_at timestamptz not null default clock_timestamp(),
  answered_at timestamptz,
  operation_key uuid,
  state text not null check (state in ('pending','question_ready','answered','feedback_ready','failed')),
  error text check (error in ('provider_unavailable','invalid_feedback','quota_exhausted','access_denied')),
  check ((answer is null) = (answered_at is null) and (answer is null) = (operation_key is null)),
  check ((question is null) = (topic is null)),
  check (answer is null or question is not null),
  check ((state = 'feedback_ready') = (feedback is not null) and (score is null or feedback is not null)),
  check ((error is not null) = (state = 'failed')),
  unique (session_id, ordinal),
  unique (session_id, operation_key)
);

create table practice_jobs (
  id uuid primary key,
  turn_id uuid not null references practice_turns(id) on delete cascade,
  kind text not null check (kind in ('question','feedback')),
  state text not null default 'pending' check (state in ('pending','processing','done','failed','cancelled')),
  attempts smallint not null default 0 check (attempts between 0 and 5),
  version int not null check (version > 0),
  available_at timestamptz not null default clock_timestamp(),
  lease_token uuid,
  lease_until timestamptz,
  reserved_id uuid references usage_reservations(id) on delete set null,
  evidence_digest text check (evidence_digest is null or length(evidence_digest) = 64),
  check ((state = 'processing') = (lease_token is not null and lease_until is not null)),
  check ((lease_token is null) = (lease_until is null)),
  unique (turn_id, kind)
);
create index practice_jobs_pending on practice_jobs (available_at, id) where state = 'pending';
create index practice_jobs_leased on practice_jobs (lease_until, id) where state = 'processing';

create table practice_worker_heartbeats (
  worker_id text primary key check (length(worker_id) between 1 and 128),
  model_key text not null,
  provider text not null,
  model_name text not null,
  last_poll_at timestamptz not null
);

alter table meetings add column goal_snapshot jsonb
  check (goal_snapshot is null or (jsonb_typeof(goal_snapshot) = 'object' and octet_length(goal_snapshot::text) <= 4096));
