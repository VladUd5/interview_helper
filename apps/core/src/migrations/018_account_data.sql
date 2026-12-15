-- Deletion acceptance and file work survive process crashes. A completed job
-- retains only an opaque job ID and dates, not the account ID or email.
create table account_deletion_jobs (
  id uuid primary key,
  owner_id uuid unique references users(id),
  requested_at timestamptz not null,
  available_at timestamptz not null,
  attempts integer not null default 0 check (attempts >= 0),
  finished_at timestamptz,
  check ((owner_id is null) = (finished_at is not null))
);
create index account_deletion_due on account_deletion_jobs (available_at, id) where finished_at is null;

alter table desktop_history_file_deletions add column owner_id uuid;
create index desktop_history_file_deletions_owner on desktop_history_file_deletions (owner_id, meeting_id);

-- Fill in the owner even when a desktop history delete originates in older
-- code; the row remains available for account deletion after the meeting is gone.
create function queue_owned_meeting_file_deletion() returns trigger language plpgsql as $$
begin
  insert into desktop_history_file_deletions (meeting_id, owner_id)
  values (old.id, old.user_id)
  on conflict (meeting_id) do update set owner_id = excluded.owner_id;
  return old;
end;
$$;
create trigger queue_owned_meeting_file_deletion before delete on meetings
  for each row execute function queue_owned_meeting_file_deletion();

-- In-flight cabinet operations that authenticated before deletion cannot
-- create new owner data while the account's file cleanup is pending.
create function check_account_not_deleting(owner uuid) returns boolean language plpgsql as $$
begin
  perform id from users where id = owner for key share;
  return found and not exists (
    select 1 from account_access where user_id = owner and state = 'deleting'
  );
end;
$$;

create function fence_account_insert() returns trigger language plpgsql as $$
begin
  if new.user_id is not null and not check_account_not_deleting(new.user_id) then
    raise foreign_key_violation using message = 'account unavailable';
  end if;
  return new;
end;
$$;

do $$
declare account_table text;
begin
  foreach account_table in array array[
    'user_settings','contexts','documents','meetings','desktop_session_operations',
    'desktop_auth_handoffs','account_sessions','billing_orders','access_grants',
    'usage_reservations','job_goals','practice_sessions','user_embedding_settings'
  ] loop
    execute format('create trigger fence_account_insert before insert on %I for each row execute function fence_account_insert()',
      account_table);
  end loop;
end;
$$;

create function fence_application_insert() returns trigger language plpgsql as $$
begin
  if not check_account_not_deleting(new.owner_id) then
    raise foreign_key_violation using message = 'account unavailable';
  end if;
  return new;
end;
$$;
create trigger fence_application_insert before insert on application_accounts
  for each row execute function fence_application_insert();
create trigger fence_application_insert before insert on job_applications
  for each row execute function fence_application_insert();

-- The demo adapter records delivery outside the worker transaction and has
-- no account FK. Fence its in-flight deliveries before deleting its rows.
create table erased_fake_application_operations (
  operation_id uuid primary key, expires_at timestamptz not null
);
create function fence_fake_application_receipt() returns trigger language plpgsql as $$
declare owner uuid;
begin
  select owner_id into owner from job_applications where id = new.operation_id;
  if exists (select 1 from erased_fake_application_operations where operation_id = new.operation_id)
    or (owner is not null and not check_account_not_deleting(owner)) then
    return null;
  end if;
  return new;
end;
$$;
create trigger fence_fake_application_receipt before insert on fake_application_receipts
  for each row execute function fence_fake_application_receipt();

-- Pseudonymized fiscal data only, without an account or order reference.
-- Core retains this ledger only under the configured commercial schedule.
create table erased_account_payments (
  id uuid primary key default gen_random_uuid(),
  processor_reference text,
  amount_minor bigint not null,
  refunded_minor bigint not null,
  currency text not null,
  paid_at timestamptz not null,
  expires_at timestamptz not null
);
create index erased_account_payments_expiry on erased_account_payments(expires_at);

alter table meetings add column media_erased_at timestamptz;
create index meetings_retention_closed on meetings (ended_at, id) where state = 'closed';
