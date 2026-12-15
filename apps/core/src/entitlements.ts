import { randomUUID } from 'node:crypto';
import { CoreError } from '@ia/shared';
import { assertAccountAccess, inAccountTransaction } from './account-access.js';
import { commercialPolicy, planKeys, planSchema, usageKinds,
  type CommercialPlan, type CommercialPolicy, type UsageKind } from './commercial-policy.js';
import type { Db } from './db.js';

type Queryable = Pick<Db, 'query'>;
const DAY_MS = 86_400_000;
const RESERVATION_MS = 120_000;
const MAX_AUDIO_SLICE = 10;
const AUDIO_CHANNELS = 2;
const COST_ROUTES = { review_jobs: '@review', practice_turns: '@practice', embedding_requests: '@embedding' };
const denied = (): never => { throw new CoreError('access_denied', 'Доступ или лимит исчерпан'); };

export async function syncCommercialPlans(db: Db, policy: CommercialPolicy): Promise<void> {
  if (policy.mode !== 'commercial') return;
  await inAccountTransaction(db, async client => {
    for (const key of planKeys) {
      const p = planSchema.parse(policy.plans[key]);
      await client.query(
        `insert into commercial_plans (key,enabled,price_minor,currency,duration_days,live_seconds,
           practice_turns,review_jobs,document_count,text_requests,vision_requests,embedding_requests,model_keys)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         on conflict (key) do update set enabled=excluded.enabled, price_minor=excluded.price_minor,
           currency=excluded.currency,duration_days=excluded.duration_days,live_seconds=excluded.live_seconds,
           practice_turns=excluded.practice_turns,review_jobs=excluded.review_jobs,document_count=excluded.document_count,
           text_requests=excluded.text_requests,vision_requests=excluded.vision_requests,
           embedding_requests=excluded.embedding_requests,model_keys=excluded.model_keys`,
        [p.key, p.enabled, p.priceMinor, p.currency, p.durationDays, ...usageKinds.map(kind => p.limits[kind]), p.modelKeys]);
    }
  });
}

export async function validateCommercialCatalog(db: Queryable, policy: CommercialPolicy): Promise<void> {
  if (policy.mode !== 'commercial') return;
  const { rows } = await db.query<{ key: string; provider: string; fallbacks: string[] }>(
    'select key, provider, fallbacks from catalog_models where enabled');
  const defaults = await db.query<{ model_key: string }>('select model_key from app_defaults');
  const models = new Map(rows.map(row => [row.key, row]));
  for (const plan of Object.values(policy.plans).filter(p => p.enabled)) {
    const keys = new Set(plan.modelKeys);
    if (!defaults.rows.length || defaults.rows.some(row => !keys.has(row.model_key))) {
      throw new Error('Commercial plan lacks a required catalog default');
    }
    for (const key of keys) {
      const model = models.get(key);
      if (!model || ['fake', 'codex-local'].includes(model.provider) || model.fallbacks.some(k => !keys.has(k))) {
        throw new Error('Invalid commercial model or fallback configuration');
      }
    }
  }
}

export async function ensureTrial(client: Queryable, userId: string, now: Date, policy: CommercialPolicy): Promise<void> {
  if (policy.mode !== 'commercial') return;
  const p = policy.plans.trial;
  await client.query(
    `insert into access_grants (id,user_id,kind,starts_at,ends_at,snapshot)
       select $1,$2,'trial',$3,$4,$5 from account_access
       where user_id=$2 and state='active' and verified_at is not null
       on conflict (user_id) where kind='trial' do nothing`,
    [randomUUID(), userId, now, new Date(now.getTime() + p.durationDays * DAY_MS), p]);
}

/** Called only inside the payment transaction after authoritative gateway verification. */
export async function grantPurchase(client: Queryable, userId: string, orderId: string,
  snapshot: CommercialPlan, now: Date): Promise<void> {
  const plan = planSchema.parse(snapshot);
  if (plan.key === 'trial' || !plan.enabled) denied();
  await client.query('select id from users where id=$1 for update', [userId]);
  const { rows: [row] } = await client.query<{ paid_through: Date | null }>(
    "select max(ends_at) as paid_through from access_grants where user_id=$1 and kind='purchase' and revoked_at is null", [userId]);
  const start = Math.max(now.getTime(), row?.paid_through?.getTime() ?? 0);
  await client.query(
    `insert into access_grants (id,user_id,order_id,kind,starts_at,ends_at,snapshot)
       values ($1,$2,$3,'purchase',$4,$5,$6) on conflict (order_id) do nothing`,
    [randomUUID(), userId, orderId, new Date(start), new Date(start + plan.durationDays * DAY_MS), plan]);
}

export async function revokePurchase(client: Queryable, orderId: string, now: Date): Promise<void> {
  await client.query('update access_grants set revoked_at=$2 where order_id=$1 and revoked_at is null', [orderId, now]);
}

interface GrantRow { id: string; user_id: string; starts_at: Date; ends_at: Date; snapshot: CommercialPlan }
async function currentGrant(client: Queryable, userId: string, now: Date, lock: boolean) {
  const { rows: [grant] } = await client.query<GrantRow>(
    `select id,user_id,starts_at,ends_at,snapshot from access_grants
     where user_id=$1 and starts_at <= $2 and ends_at > $2 and revoked_at is null
     order by (kind='purchase') desc, (kind='migration') desc, starts_at desc, id limit 1${lock ? ' for update' : ''}`,
    [userId, now]);
  if (!grant) return null;
  return { ...grant, snapshot: planSchema.parse(grant.snapshot) };
}

async function remainingUnits(client: Queryable, grant: GrantRow) {
  const left = { ...grant.snapshot.limits };
  const { rows } = await client.query<{ kind: UsageKind; units: string }>(
    `select kind,sum(case when state='reserved' then reserved_units else settled_units end) as units
     from usage_reservations where grant_id=$1 and state<>'released' group by kind`, [grant.id]);
  for (const row of rows) left[row.kind] = Math.max(0, left[row.kind] - Number(row.units));
  // Documents consume storage slots, not a lifetime upload allowance. Changing
  // plans must not hide documents uploaded during a previous grant.
  const { rows: [stored] } = await client.query<{ count: string }>(
    'select count(*) from documents where user_id=$1', [grant.user_id]);
  left.document_count = Math.max(0, left.document_count - Number(stored!.count));
  return left;
}

export async function readEntitlements(db: Db, userId: string, now = new Date()) {
  const grant = await currentGrant(db, userId, now, false);
  if (!grant) return null;
  return {
    key: grant.snapshot.key, startsAt: grant.starts_at.toISOString(), endsAt: grant.ends_at.toISOString(),
    limits: grant.snapshot.limits, modelKeys: grant.snapshot.modelKeys, remaining: await remainingUnits(db, grant),
  };
}

/** For guards inside existing owner transactions, before any writes or queued provider work. */
export async function requireEntitlement(db: Db, client: Queryable, userId: string,
  options: { modelKeys?: string[]; kind?: UsageKind; now?: Date } = {}): Promise<CommercialPlan | undefined> {
  if (commercialPolicy(db).mode === 'beta') return;
  await assertAccountAccess(db, userId, { client, lock: true, requireConsent: true });
  const grant = await currentGrant(client, userId, options.now ?? new Date(), true);
  if (!grant || options.modelKeys?.some(k => !grant.snapshot.modelKeys.includes(k))) return denied();
  if (options.kind && !(await remainingUnits(client, grant))[options.kind]) return denied();
  return grant.snapshot;
}

export interface UsageRequest {
  userId: string;
  kind: UsageKind;
  operationKey: string;
  modelKey?: string;
  provider?: string;
  units?: number;
  /** Only for a review job whose individual model calls reserve their own budget. */
  costless?: boolean;
}
export interface UsageTicket { id: string; units: number; expiresAt: string; duplicate: boolean }
function estimate(policy: CommercialPolicy, input: UsageRequest, units: number) {
  if (input.kind === 'document_count' || (input.kind === 'review_jobs' && input.costless)) return 0;
  const route = input.kind === 'text_requests' || input.kind === 'vision_requests' || input.kind === 'live_seconds'
    ? input.modelKey : COST_ROUTES[input.kind];
  const rate = route && Object.hasOwn(policy.costs, route) ? policy.costs[route] : undefined;
  if (!rate) return denied();
  return rate * units * (input.kind === 'live_seconds' ? AUDIO_CHANNELS : 1);
}

/** Charge individual worker invocations and runtime reservations against the same UTC day. */
export async function reserveProviderBudgetInTransaction(client: Queryable, now: Date, costMicros: number,
  dailyBudgetMicros: number): Promise<void> {
  if (!Number.isSafeInteger(costMicros) || costMicros <= 0 || !Number.isSafeInteger(dailyBudgetMicros)
    || costMicros > dailyBudgetMicros) return denied();
  const result = await client.query(
    `insert into provider_budget_days (day, estimated_micros) values (($1::timestamptz at time zone 'UTC')::date,$2)
     on conflict (day) do update set estimated_micros=provider_budget_days.estimated_micros+excluded.estimated_micros
     where provider_budget_days.estimated_micros+excluded.estimated_micros <= $3`,
    [now, costMicros, dailyBudgetMicros]);
  if (!result.rowCount) return denied();
}

/** A new plan must not revive a job queued under an expired or refunded grant. */
export async function assertUsageGrant(db: Db, client: Queryable, userId: string, id: string,
  now = new Date()): Promise<void> {
  if (commercialPolicy(db).mode !== 'commercial') return;
  await assertAccountAccess(db, userId, { client, lock: true, requireConsent: true });
  const result = await client.query(
    `select 1 from usage_reservations r join access_grants g on (g.id,g.user_id)=(r.grant_id,r.user_id)
     where r.id=$1 and r.user_id=$2 and r.state<>'released'
       and g.revoked_at is null and g.starts_at <= $3 and g.ends_at > $3 for update of g`, [id, userId, now]);
  if (!result.rowCount) return denied();
}

export async function reserveInTransaction(db: Db, client: Queryable, input: UsageRequest,
  now = new Date()): Promise<UsageTicket | undefined> {
  const policy = commercialPolicy(db);
  if (policy.mode !== 'commercial') return;
  const { userId, kind, operationKey, modelKey } = input;
  let units = input.units ?? 1;
  if (!Number.isSafeInteger(units) || units < 1 || units > (kind === 'live_seconds' ? MAX_AUDIO_SLICE : 1)
    || !operationKey || operationKey.length > 256) return denied();
  await assertAccountAccess(db, userId, { client, lock: true, requireConsent: true });
  const grant = await currentGrant(client, userId, now, true);
  if (!grant || (modelKey && !grant.snapshot.modelKeys.includes(modelKey))) return denied();
  const { rows: [prior] } = await client.query<{
    id: string; reserved_units: number; expires_at: Date; model_key: string | null; grant_id: string;
  }>('select id,grant_id,reserved_units,expires_at,model_key from usage_reservations where user_id=$1 and kind=$2 and operation_key=$3',
    [userId, kind, operationKey]);
  if (prior) {
    if (prior.grant_id !== grant.id || prior.model_key !== (modelKey ?? null)) return denied();
    return { id: prior.id, units: prior.reserved_units, expiresAt: prior.expires_at.toISOString(), duplicate: true };
  }
  const left = (await remainingUnits(client, grant))[kind];
  if (kind === 'live_seconds') {
    units = Math.min(units, left, Math.floor((grant.ends_at.getTime() - now.getTime()) / 1000));
  }
  if (units <= 0 || left < units) return denied();
  const cost = estimate(policy, input, units);
  if (cost) await reserveProviderBudgetInTransaction(client, now, cost, policy.dailyBudgetMicros);
  const id = randomUUID();
  const expiresAt = new Date(Math.min(grant.ends_at.getTime(), now.getTime()
    + (kind === 'live_seconds' ? units * 1000 : RESERVATION_MS)));
  await client.query(
    `insert into usage_reservations (id,grant_id,user_id,kind,operation_key,model_key,provider,reserved_units,
       estimated_micros,state,expires_at,created_at,updated_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'reserved',$10,$11,$11)`,
    [id, grant.id, userId, kind, operationKey, modelKey ?? null, input.provider ?? null, units, cost, expiresAt, now]);
  return { id, units, expiresAt: expiresAt.toISOString(), duplicate: false };
}
export async function reserveUsage(db: Db, input: UsageRequest, now = new Date()) {
  if (commercialPolicy(db).mode === 'beta') return;
  return inAccountTransaction(db, client => reserveInTransaction(db, client, input, now));
}

export async function settleInTransaction(client: Queryable, userId: string, id: string, used: number): Promise<void> {
  if (!Number.isSafeInteger(used) || used < 0) return denied();
  const { rows: [ticket] } = await client.query<{ reserved_units: number; estimated_micros: string; created_at: Date }>(
    `select reserved_units,estimated_micros,created_at from usage_reservations
      where user_id=$1 and id=$2 and state='reserved' for update`, [userId, id]);
  if (!ticket) return;
  if (used > ticket.reserved_units) return denied();
  const refund = Number(ticket.estimated_micros) / ticket.reserved_units * (ticket.reserved_units - used);
  await client.query(
    `update usage_reservations set settled_units=$2,state=$3,estimated_micros=estimated_micros-$4,updated_at=now()
     where id=$1`, [id, used, used ? 'settled' : 'released', refund]);
  if (refund > 0) {
    await client.query(
      `update provider_budget_days set estimated_micros=estimated_micros-$2
       where day=($1::timestamptz at time zone 'UTC')::date`, [ticket.created_at, refund]);
  }
}

export async function settleUsage(db: Db, userId: string, id: string, used: number): Promise<void> {
  await inAccountTransaction(db, client => settleInTransaction(client, userId, id, used));
}

export async function reconcileUsage(db: Db): Promise<void> {
  // An abandoned lease may already have reached the provider: no speculative refund after a crash.
  await db.query(
    `update usage_reservations set state='settled',settled_units=reserved_units,updated_at=now()
      where id in (select id from usage_reservations where state='reserved' and expires_at <= now()
        order by expires_at limit 500 for update skip locked)`);
}
