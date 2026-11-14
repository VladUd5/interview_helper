create table users (
  id uuid primary key, email text unique not null,
  role text not null default 'user' check (role in ('user','admin')),
  plan text not null default 'group', language text not null default 'ru',
  created_at timestamptz not null default now());
create table allowed_emails (email text primary key, added_at timestamptz not null default now());
create table login_codes (
  email text primary key, code_hash text not null, expires_at timestamptz not null,
  attempts_left int not null, sent_at timestamptz not null);
create table catalog_models (
  key text primary key, kind text not null check (kind in ('speech','text','vision')),
  provider text not null, model text not null, title text not null,
  features text[] not null default '{}', reasoning text not null default 'off',
  fallbacks text[] not null default '{}', first_token_deadline_ms int not null default 3000,
  enabled boolean not null default true, median_first_token_ms int);
create table app_defaults (name text primary key check (name in ('speech','text','vision','fast')), model_key text not null);
create table user_settings (
  user_id uuid primary key references users, speech_model text, text_model text, vision_model text,
  dual_answer boolean not null default false);
create table contexts (
  id uuid primary key, user_id uuid not null references users, active boolean not null default true,
  text text not null default '', terms text[] not null default '{}', fields jsonb not null default '{}',
  updated_at timestamptz not null default now());
create unique index contexts_one_active on contexts (user_id) where active;
create table meetings (
  id uuid primary key, user_id uuid not null references users, title text not null,
  started_at timestamptz not null, ended_at timestamptz,
  state text not null check (state in ('active','closed')),
  close_reason text check (close_reason in ('user','node','silence')),
  last_event_at timestamptz not null);
create index meetings_active on meetings (user_id) where state = 'active';
create table meeting_events (
  id uuid primary key, meeting_id uuid not null references meetings,
  at timestamptz not null, type text not null, payload jsonb not null);
create index meeting_events_feed on meeting_events (meeting_id, at);
create table latency_samples (
  id bigserial primary key, model text not null,
  source text not null check (source in ('probe','answer')), first_token_ms int not null, at timestamptz not null);
create index latency_samples_model_at on latency_samples (model, at);
create table files (
  key text primary key, meeting_id uuid not null references meetings,
  mime text not null, size int not null, created_at timestamptz not null default now());
