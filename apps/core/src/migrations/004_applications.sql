create table application_settings (
  platform text primary key check (platform = 'fake'),
  enabled boolean not null default true
);
insert into application_settings (platform) values ('fake');

create table application_accounts (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references users(id) on delete cascade,
  platform text not null references application_settings(platform),
  external_id text not null,
  title text not null,
  enabled boolean not null default true,
  unique (owner_id, platform, external_id),
  unique (owner_id, id)
);

create function keep_application_account_identity() returns trigger language plpgsql as $$
begin
  if row(new.id, new.owner_id, new.platform, new.external_id)
    is distinct from row(old.id, old.owner_id, old.platform, old.external_id) then
    raise check_violation using message = 'application account identity is immutable';
  end if;
  return new;
end;
$$;
create trigger keep_application_account_identity before update on application_accounts
  for each row execute function keep_application_account_identity();

create table application_resumes (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  account_id uuid not null,
  title text not null,
  version integer not null check (version > 0),
  unique (owner_id, account_id, id),
  foreign key (owner_id, account_id) references application_accounts(owner_id, id) on delete cascade
);

-- Only synthetic data; provision once for existing and future cabinet users.
create function provision_application_demo(owner uuid) returns void language sql as $$
  with account as (
    insert into application_accounts (owner_id, platform, external_id, title)
    values (owner, 'fake', owner::text, 'Демонстрационный аккаунт')
    on conflict (owner_id, platform, external_id) do nothing
    returning owner_id, id
  )
  insert into application_resumes (owner_id, account_id, title, version)
  select owner_id, id, demo.title, 1 from account
  cross join (values ('Демонстрационное резюме · разработка'),
                     ('Демонстрационное резюме · аналитика')) as demo(title)
$$;
select provision_application_demo(id) from users;

create function provision_application_demo_user() returns trigger language plpgsql as $$
begin
  perform provision_application_demo(new.id);
  return new;
end;
$$;
create trigger provision_application_demo_user after insert on users
  for each row execute function provision_application_demo_user();

create table job_applications (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  account_id uuid not null,
  vacancy_id text not null,
  resume_id uuid not null,
  preview jsonb not null,
  version integer not null default 1 check (version > 0),
  status text not null default 'draft' check (status in (
    'draft', 'queued', 'dispatching', 'cancelled', 'submitted', 'rejected', 'failed', 'unknown'
  )),
  confirmed_by uuid,
  confirmed_at timestamptz,
  confirmed_version integer,
  receipt text,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  unique (owner_id, id),
  unique (owner_id, account_id, vacancy_id),
  foreign key (owner_id, account_id) references application_accounts(owner_id, id) on delete restrict,
  foreign key (owner_id, account_id, resume_id) references application_resumes(owner_id, account_id, id) on delete restrict,
  check ((status = 'draft' and confirmed_version is null and confirmed_at is null and confirmed_by is null)
      or (status <> 'draft' and confirmed_at is not null and confirmed_version is not null
          and confirmed_version = version and confirmed_by is not null and confirmed_by = owner_id)),
  check ((receipt is not null) = (status = 'submitted'))
);
create index job_applications_owner_history on job_applications (owner_id, created_at desc, id desc);

create function keep_confirmed_application_snapshot() returns trigger language plpgsql as $$
begin
  if old.confirmed_at is not null and row(new.id, new.owner_id, new.account_id, new.vacancy_id, new.resume_id,
    new.preview, new.version, new.confirmed_by, new.confirmed_at, new.confirmed_version, new.created_at)
    is distinct from row(old.id, old.owner_id, old.account_id, old.vacancy_id, old.resume_id,
    old.preview, old.version, old.confirmed_by, old.confirmed_at, old.confirmed_version, old.created_at) then
    raise check_violation using message = 'confirmed application snapshot is immutable';
  end if;
  return new;
end;
$$;
create trigger keep_confirmed_application_snapshot before update on job_applications
  for each row execute function keep_confirmed_application_snapshot();

create table application_jobs (
  application_id uuid primary key references job_applications(id) on delete cascade,
  run_at timestamptz not null default clock_timestamp(),
  generation integer not null default 0 check (generation >= 0),
  lease_until timestamptz
);
create index application_jobs_schedule on application_jobs (run_at, application_id);

create table application_confirm_keys (
  owner_id uuid not null,
  operation_key text not null,
  fingerprint text not null,
  application_id uuid not null,
  primary key (owner_id, operation_key),
  foreign key (owner_id, application_id) references job_applications(owner_id, id) on delete cascade
);

create table application_events (
  sequence bigint generated always as identity primary key,
  application_id uuid not null references job_applications(id) on delete cascade,
  status text not null,
  code text not null,
  version integer not null,
  at timestamptz not null default clock_timestamp()
);
create index application_events_history on application_events (application_id, sequence);

create table application_attempts (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null references application_jobs(application_id) on delete cascade,
  generation integer not null,
  stage text not null check (stage in ('submit', 'reconcile')),
  code text,
  receipt text,
  started_at timestamptz not null default clock_timestamp(),
  finished_at timestamptz,
  unique (application_id, generation),
  check ((code is null) = (finished_at is null))
);

-- Fake platform state, deliberately independent of queue transactions and retention.
create table fake_application_receipts (
  operation_id uuid primary key,
  external_account_id text not null,
  receipt text not null unique,
  accepted_at timestamptz not null default clock_timestamp()
);
