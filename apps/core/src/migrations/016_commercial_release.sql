-- Additive only. No registration, purchase, provider call or grant on upgrade.
create table commercial_plans (
  key text primary key check (key in ('trial','start','pro')),
  enabled boolean not null,
  price_minor bigint not null check (price_minor between 0 and 100000000),
  currency text not null check (currency = 'RUB'),
  duration_days int not null check (duration_days between 1 and 365),
  live_seconds int not null check (live_seconds >= 0),
  practice_turns int not null check (practice_turns >= 0),
  review_jobs int not null check (review_jobs >= 0),
  document_count int not null check (document_count >= 0),
  text_requests int not null check (text_requests >= 0),
  vision_requests int not null check (vision_requests >= 0),
  embedding_requests int not null check (embedding_requests >= 0),
  model_keys text[] not null check (cardinality(model_keys) between 1 and 256),
  check ((key = 'trial' and price_minor = 0) or (key <> 'trial' and price_minor > 0 and duration_days = 30))
);

create table billing_orders (
  id uuid primary key,
  user_id uuid not null references users(id),
  plan_key text not null references commercial_plans(key) check (plan_key in ('start','pro')),
  client_request_id uuid not null,
  idempotency_key uuid not null unique,
  amount_minor bigint not null check (amount_minor between 1 and 100000000),
  currency text not null check (currency = 'RUB'),
  snapshot jsonb not null check (jsonb_typeof(snapshot) = 'object'),
  merchant_account_id text not null check (length(merchant_account_id) between 1 and 64),
  return_url text not null check (length(return_url) between 1 and 2048),
  status text not null check (status in ('creating','pending','succeeded','canceled','refunded','needs_reconciliation')),
  provider_payment_id text unique check (length(provider_payment_id) between 1 and 128),
  confirmation_url text check (length(confirmation_url) between 1 and 4096),
  next_check_at timestamptz default now(),
  check_attempts int not null default 0 check (check_attempts >= 0),
  refresh_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  paid_at timestamptz,
  unique (id,user_id),
  unique (user_id,client_request_id)
);
create index billing_orders_history on billing_orders (user_id, created_at desc, id desc);
create index billing_orders_due on billing_orders (next_check_at) where next_check_at is not null;
create table billing_refunds (
  provider_refund_id text primary key check (length(provider_refund_id) between 1 and 128),
  order_id uuid not null references billing_orders(id) on delete cascade,
  amount_minor bigint not null check (amount_minor between 1 and 100000000),
  created_at timestamptz not null default now()
);
create index billing_refunds_order on billing_refunds (order_id);

create table access_grants (
  id uuid primary key,
  user_id uuid not null references users(id),
  order_id uuid unique,
  kind text not null check (kind in ('trial','purchase','migration')),
  starts_at timestamptz not null,
  ends_at timestamptz not null check (ends_at > starts_at),
  revoked_at timestamptz,
  snapshot jsonb not null check (jsonb_typeof(snapshot) = 'object'),
  unique(id,user_id),
  foreign key (order_id,user_id) references billing_orders(id,user_id),
  check ((kind='purchase') = (order_id is not null))
);
create unique index access_grants_single_trial on access_grants (user_id) where kind = 'trial';
create index access_grants_current on access_grants (user_id,ends_at,starts_at) where revoked_at is null;

-- Price, owner and the promised limits cannot be rewritten by reconciliation.
create function protect_commercial_snapshot() returns trigger language plpgsql as $$
begin
  if new.id <> old.id or new.user_id <> old.user_id or new.snapshot <> old.snapshot then
    raise exception 'immutable grant or order';
  end if;
  if tg_table_name = 'billing_orders' then
    if new.amount_minor <> old.amount_minor or new.currency <> old.currency or new.plan_key <> old.plan_key
      or new.client_request_id <> old.client_request_id or new.idempotency_key <> old.idempotency_key
      or new.merchant_account_id <> old.merchant_account_id or new.return_url <> old.return_url
      or (old.provider_payment_id is not null and new.provider_payment_id is distinct from old.provider_payment_id) then
      raise exception 'immutable billing details';
    end if;
  elsif new.kind <> old.kind or new.order_id is distinct from old.order_id
    or new.starts_at <> old.starts_at or new.ends_at <> old.ends_at
    or (old.revoked_at is not null and new.revoked_at is distinct from old.revoked_at) then
    raise exception 'immutable grant details';
  end if;
  return new;
end
$$;
create trigger protect_order before update on billing_orders for each row execute function protect_commercial_snapshot();
create trigger protect_grant before update on access_grants for each row execute function protect_commercial_snapshot();

create table usage_reservations (
  id uuid primary key,
  grant_id uuid not null,
  user_id uuid not null references users(id),
  kind text not null check (kind in ('live_seconds','practice_turns','review_jobs','document_count',
    'text_requests','vision_requests','embedding_requests')),
  operation_key text not null check (length(operation_key) between 1 and 256),
  model_key text check (length(model_key) between 1 and 160),
  provider text check (length(provider) between 1 and 160),
  reserved_units int not null check (reserved_units between 1 and 10000000),
  settled_units int not null default 0 check (settled_units between 0 and reserved_units),
  estimated_micros bigint not null check (estimated_micros >= 0),
  state text not null check (state in ('reserved','settled','released')),
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (grant_id,user_id) references access_grants(id,user_id),
  unique (grant_id,kind,operation_key),
  unique (user_id,kind,operation_key),
  check (state = 'settled' or settled_units = 0)
);
create index usage_reservations_meter on usage_reservations (grant_id,kind,state);
create index usage_reservations_expiry on usage_reservations (expires_at) where state = 'reserved';
create table provider_budget_days (
  day date primary key,
  estimated_micros bigint not null check (estimated_micros >= 0)
);
