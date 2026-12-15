-- An explicit declaration by the account owner, not proof of third-party consent.
-- The operation UUID binds the desktop preflight to a single native lifecycle command.
create table meeting_permissions (
  user_id uuid not null references users(id) on delete cascade,
  op_id uuid not null,
  operation text not null check (operation in ('start','resume')),
  policy_version text not null check (length(policy_version) between 1 and 80),
  acknowledged_at timestamptz not null,
  account_session_id uuid references account_sessions(id) on delete set null,
  meeting_id uuid references meetings(id) on delete cascade,
  session_epoch bigint,
  goal_id uuid,
  goal_revision timestamptz,
  primary key (user_id,op_id),
  unique (meeting_id,session_epoch),
  check ((meeting_id is null and session_epoch is null) or
         (meeting_id is not null and session_epoch is not null and session_epoch > 0)),
  foreign key (goal_id,user_id) references job_goals(id,user_id) on delete set null (goal_id)
);
create index meeting_permissions_pending on meeting_permissions(acknowledged_at) where meeting_id is null;
create table next_meeting_goals (
  user_id uuid primary key references users(id) on delete cascade,
  goal_id uuid not null,
  foreign key (goal_id,user_id) references job_goals(id,user_id) on delete cascade
);
