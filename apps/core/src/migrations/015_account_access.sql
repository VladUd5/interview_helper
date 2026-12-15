create table account_access (
  user_id uuid primary key references users(id) on delete cascade,
  state text not null check (state in ('active', 'blocked', 'deleting')),
  verified_at timestamptz,
  blocked_at timestamptz,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  consent_version text,
  consented_at timestamptz,
  check (state <> 'blocked' or blocked_at is not null),
  check ((consent_version is null) = (consented_at is null))
);

-- An allowlist entry shows eligibility, not proof of email ownership: the old
-- admin CLI could create allowlisted profiles without any successful login.
insert into account_access (user_id, state, blocked_at, created_at, updated_at)
select u.id, case when a.email is null then 'blocked' else 'active' end,
       case when a.email is null then now() end, u.created_at, now()
from users u left join allowed_emails a on a.email = u.email;

create table auth_rate_buckets (
  bucket_key bytea not null check (octet_length(bucket_key) = 32),
  window_start timestamptz not null,
  request_count integer not null check (request_count > 0),
  expires_at timestamptz not null check (expires_at > window_start),
  primary key (bucket_key, window_start)
);
create index auth_rate_buckets_expires_idx on auth_rate_buckets (expires_at);

create table account_sessions (
  id uuid primary key,
  user_id uuid not null references users(id) on delete cascade,
  mode text not null check (mode in ('beta', 'commercial')),
  token_digest bytea not null unique check (octet_length(token_digest) = 32),
  created_at timestamptz not null,
  expires_at timestamptz not null check (expires_at > created_at),
  revoked_at timestamptz,
  otp_authenticated_at timestamptz
);
create index account_sessions_owner_idx on account_sessions (user_id) where revoked_at is null;
create index account_sessions_expires_idx on account_sessions (expires_at);

create table account_credentials (
  user_id uuid primary key references account_access(user_id) on delete cascade,
  salt bytea not null check (octet_length(salt) = 16),
  password_hash bytea not null check (octet_length(password_hash) = 32),
  updated_at timestamptz not null
);
