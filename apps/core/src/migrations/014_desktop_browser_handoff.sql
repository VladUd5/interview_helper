create table desktop_auth_handoffs (
  id uuid primary key,
  code_challenge text not null,
  status text not null check (status in ('pending', 'approved', 'consumed')),
  user_id uuid references users(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  approved_at timestamptz,
  consumed_at timestamptz
);

create index desktop_auth_handoffs_expires_idx on desktop_auth_handoffs (expires_at);
