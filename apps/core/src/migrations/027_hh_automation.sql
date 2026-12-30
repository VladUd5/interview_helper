create table hh_sessions (
  id uuid primary key,
  user_id uuid not null unique references users(id) on delete cascade,
  storage_state_enc bytea not null,
  iv bytea not null check (octet_length(iv) = 12),
  auth_tag bytea not null check (octet_length(auth_tag) = 16),
  domain text not null default 'hh.ru' check (char_length(domain) between 1 and 255),
  cookie_count integer not null default 0 check (cookie_count >= 0),
  status text not null default 'active'
    check (status in ('active', 'needs_user_action', 'paused', 'invalid')),
  pause_reason text
    check (pause_reason is null or pause_reason in ('captcha_required', 'login_required', 'two_factor_required', 'user_paused')),
  pause_message text check (pause_message is null or char_length(pause_message) <= 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table hh_autopilot_settings (
  user_id uuid primary key references users(id) on delete cascade,
  autopilot_enabled boolean not null default false,
  target_role text not null default '' check (char_length(target_role) <= 200),
  search_query text not null default '' check (char_length(search_query) <= 300),
  desired_salary integer check (desired_salary is null or (desired_salary >= 0 and desired_salary <= 100000000)),
  profile_text text not null default '' check (char_length(profile_text) <= 20000),
  excluded_terms text[] not null default '{}'::text[] check (coalesce(array_length(excluded_terms, 1), 0) <= 50),
  daily_apply_limit integer not null default 20 check (daily_apply_limit between 1 and 100),
  daily_chat_reply_limit integer not null default 30 check (daily_chat_reply_limit between 1 and 100),
  daily_resume_limit integer not null default 3 check (daily_resume_limit between 1 and 20),
  updated_at timestamptz not null default now()
);

create table hh_jobs (
  id uuid primary key,
  user_id uuid not null references users(id) on delete cascade,
  job_type text not null check (job_type in ('resume_sync', 'vacancy_apply', 'chat_reply', 'full_cycle')),
  status text not null default 'queued'
    check (status in ('queued', 'running', 'needs_user_action', 'completed', 'failed', 'cancelled')),
  pause_reason text
    check (pause_reason is null or pause_reason in ('captcha_required', 'login_required', 'two_factor_required', 'user_paused')),
  pause_message text check (pause_message is null or char_length(pause_message) <= 500),
  error_code text check (error_code is null or char_length(error_code) <= 64),
  error_message text check (error_message is null or char_length(error_message) <= 500),
  lease_token uuid,
  lease_until timestamptz,
  worker_id text check (worker_id is null or char_length(worker_id) <= 128),
  heartbeat_at timestamptz,
  attempts integer not null default 0 check (attempts >= 0),
  resumes_synced integer not null default 0 check (resumes_synced >= 0),
  vacancies_applied integer not null default 0 check (vacancies_applied >= 0),
  chats_replied integer not null default 0 check (chats_replied >= 0),
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz not null default now()
);

create unique index hh_jobs_one_active_per_user
  on hh_jobs (user_id)
  where status in ('queued', 'running');

create index hh_jobs_queue_idx
  on hh_jobs (status, lease_until, created_at);

create index hh_jobs_user_recent_idx
  on hh_jobs (user_id, created_at desc, id desc);

create table hh_actions_log (
  id uuid primary key,
  user_id uuid not null references users(id) on delete cascade,
  job_id uuid references hh_jobs(id) on delete set null,
  action_kind text not null
    check (action_kind in ('resume_create', 'resume_update', 'resume_sync', 'vacancy_apply', 'chat_reply', 'pause_user_action')),
  status text not null default 'completed'
    check (status in ('completed', 'skipped', 'blocked', 'failed')),
  resume_id text check (resume_id is null or char_length(resume_id) <= 128),
  vacancy_id text check (vacancy_id is null or char_length(vacancy_id) <= 64),
  negotiation_id text check (negotiation_id is null or char_length(negotiation_id) <= 128),
  last_message_hash text check (last_message_hash is null or char_length(last_message_hash) <= 128),
  target_title text check (target_title is null or char_length(target_title) <= 300),
  company_name text check (company_name is null or char_length(company_name) <= 300),
  target_url text check (target_url is null or char_length(target_url) <= 500),
  summary text check (summary is null or char_length(summary) <= 1000),
  created_at timestamptz not null default now()
);

create unique index hh_actions_unique_vacancy_apply
  on hh_actions_log (user_id, vacancy_id)
  where action_kind = 'vacancy_apply' and status = 'completed' and vacancy_id is not null;

create unique index hh_actions_unique_chat_reply
  on hh_actions_log (user_id, negotiation_id, last_message_hash)
  where action_kind = 'chat_reply' and status = 'completed' and negotiation_id is not null and last_message_hash is not null;

create index hh_actions_user_recent_idx
  on hh_actions_log (user_id, created_at desc, id desc);

create table hh_daily_counters (
  user_id uuid not null references users(id) on delete cascade,
  day_utc date not null,
  resumes_count integer not null default 0 check (resumes_count >= 0),
  applies_count integer not null default 0 check (applies_count >= 0),
  chat_replies_count integer not null default 0 check (chat_replies_count >= 0),
  updated_at timestamptz not null default now(),
  primary key (user_id, day_utc)
);
