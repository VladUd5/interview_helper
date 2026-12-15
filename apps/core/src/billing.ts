import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { planSchema, type CommercialPlan, type CommercialPolicy, type PlanKey } from './commercial-policy.js';
import type { Db } from './db.js';
import { grantPurchase, readEntitlements, revokePurchase } from './entitlements.js';
import { hostedConfirmationUrl, YooKassaError, type YooKassa, type YooKassaPayment } from './billing-yookassa.js';

const PAID_PLANS = ['start', 'pro'] as const;
const ORDER_PAGE_SIZE = 20;
const RECONCILE_BATCH = 8;
const MAX_CHECKS = 16;
const INITIAL_RETRY_MS = 15_000;
const MAX_RETRY_MS = 60 * 60_000;
const CREATE_RETRY_WINDOW_MS = (24 * 60 - 1) * 60_000;
const REFRESH_INTERVAL_MS = 15_000;
const CABINET_BILLING = '/cabinet#billing';
const CHECKABLE = new Set<BillingStatus>(['creating', 'pending', 'needs_reconciliation']);

export type BillingStatus = 'creating' | 'pending' | 'succeeded' | 'canceled' | 'refunded' | 'needs_reconciliation';
type BillingErrorCode = 'disabled' | 'not_found' | 'plan_unavailable' | 'conflict' | 'consent_required' | 'unavailable' | 'throttled';

export class BillingError extends Error {
  constructor(readonly code: BillingErrorCode) {
    super('Операция оплаты недоступна');
  }
}

export interface BillingDeps {
  db: Db;
  policy: CommercialPolicy;
  provider?: YooKassa;
  now?: () => Date;
}

interface BillingRow {
  id: string;
  user_id: string;
  plan_key: PlanKey;
  amount_minor: string;
  currency: 'RUB';
  snapshot: CommercialPlan;
  status: BillingStatus;
  idempotency_key: string;
  provider_payment_id: string | null;
  confirmation_url: string | null;
  merchant_account_id: string;
  return_url: string;
  paid_at: Date | null;
  created_at: Date;
  updated_at: Date;
  check_attempts: number;
  next_check_at: Date | null;
}

function checkoutUrl(policy: CommercialPolicy): string | null {
  const base = URL.parse(policy.publicBaseUrl);
  return base?.protocol === 'https:' && !base.username && !base.password
    ? new URL(CABINET_BILLING, base).href : null;
}

function enabled({ policy, provider }: BillingDeps): boolean {
  return policy.mode === 'commercial' && policy.billingEnabled && Boolean(
    provider && policy.shopId && policy.shopSecret && checkoutUrl(policy),
  );
}

function billingProvider(deps: BillingDeps): YooKassa {
  if (!enabled(deps) || !deps.provider) throw new BillingError('disabled');
  return deps.provider;
}

const currentTime = (deps: BillingDeps): Date => deps.now?.() ?? new Date();

async function transaction<T>(db: Db, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query('begin');
    const result = await run(client);
    await client.query('commit');
    return result;
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

function orderView(row: BillingRow, showConfirmation: boolean) {
  return {
    id: row.id,
    planKey: row.plan_key,
    amountMinor: Number(row.amount_minor),
    currency: row.currency,
    status: row.status,
    confirmationUrl: showConfirmation && row.status === 'pending' ? hostedConfirmationUrl(row.confirmation_url) : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    paidAt: row.paid_at?.toISOString() ?? null,
  };
}

async function ownerOrder(db: Db, userId: string, id: string): Promise<BillingRow> {
  const { rows: [row] } = await db.query<BillingRow>('select * from billing_orders where id = $1 and user_id = $2', [id, userId]);
  if (!row) throw new BillingError('not_found');
  return row;
}

export async function readBilling(deps: BillingDeps, userId: string, cursor?: string) {
  const { db, policy } = deps;
  const orders = await db.query<BillingRow>(
    `select * from billing_orders
     where user_id = $1 and ($2::uuid is null or (created_at, id) < (
       select created_at, id from billing_orders where id = $2 and user_id = $1))
     order by created_at desc, id desc limit $3`, [userId, cursor ?? null, ORDER_PAGE_SIZE + 1],
  );
  const page = orders.rows.slice(0, ORDER_PAGE_SIZE);
  const billingEnabled = enabled(deps);
  return {
    mode: policy.mode,
    billingEnabled,
    plans: policy.mode === 'commercial' ? Object.values(policy.plans).filter((plan) => plan.enabled) : [],
    entitlements: policy.mode === 'commercial' ? await readEntitlements(db, userId, currentTime(deps)) : null,
    orders: page.map((row) => orderView(row, billingEnabled)),
    nextCursor: orders.rows.length > page.length ? page.at(-1)?.id ?? null : null,
    checkoutUrl: billingEnabled ? checkoutUrl(policy) : null,
    supportEmail: policy.supportEmail || null,
  };
}

export function readDesktopBilling(deps: BillingDeps, userId: string) {
  return readBilling(deps, userId);
}

export async function readBillingOrder(deps: BillingDeps, userId: string, id: string) {
  return { order: orderView(await ownerOrder(deps.db, userId, id), enabled(deps)) };
}

export async function createBillingOrder(deps: BillingDeps, userId: string, planKey: PlanKey, requestId: string) {
  const { db, policy } = deps;
  const provider = billingProvider(deps);
  const returnUrl = checkoutUrl(policy)!;
  const order = await transaction(db, async (client) => {
    await client.query('select id from users where id = $1 for update', [userId]);
    const { rowCount: allowed } = await client.query(
      `select 1 from account_access where user_id = $1 and state = 'active'
       and verified_at is not null and consented_at is not null and consent_version = $2`, [userId, policy.policyVersion],
    );
    if (!allowed) throw new BillingError('consent_required');
    const { rows: [existing] } = await client.query<BillingRow>(
      'select * from billing_orders where user_id = $1 and client_request_id = $2', [userId, requestId],
    );
    if (existing) {
      if (existing.plan_key !== planKey) throw new BillingError('conflict');
      return existing;
    }
    const plan = policy.plans[planKey];
    if (planKey === 'trial' || !PAID_PLANS.includes(planKey) || !plan?.enabled
      || !Number.isSafeInteger(plan.priceMinor) || plan.priceMinor <= 0 || plan.currency !== 'RUB') {
      throw new BillingError('plan_unavailable');
    }
    const now = currentTime(deps);
    const { rows: [created] } = await client.query<BillingRow>(
      `insert into billing_orders
        (id, user_id, client_request_id, plan_key, amount_minor, currency, snapshot, status,
         idempotency_key, merchant_account_id, return_url, created_at, updated_at, next_check_at)
       values ($1, $2, $3, $4, $5, $6, $7, 'creating', $8, $9, $10, $11, $11, $11) returning *`,
      [randomUUID(), userId, requestId, planKey, plan.priceMinor, plan.currency, plan, randomUUID(), policy.shopId, returnUrl, now],
    );
    return created!;
  });
  await checkDueOrder(deps, provider, order.id);
  return readBillingOrder(deps, userId, order.id);
}

async function claimCheck(deps: BillingDeps, orderId: string): Promise<BillingRow | undefined> {
  return transaction(deps.db, async (client) => {
    const { rows: [row] } = await client.query<BillingRow>('select * from billing_orders where id = $1 for update', [orderId]);
    const now = currentTime(deps);
    if (!row?.next_check_at || row.next_check_at > now || !CHECKABLE.has(row.status)) return;
    const maySubmit = row.provider_payment_id !== null || Boolean((await client.query(
      `select 1 from account_access where user_id = $1 and state = 'active' and verified_at is not null
       and consented_at is not null and consent_version = $2`, [row.user_id, deps.policy.policyVersion],
    )).rowCount);
    // Creation keys are retained by YooKassa for 24 hours. Conservatively leave a margin
    // from the earliest possible submission, even if the initial HTTP response was lost.
    if (!maySubmit || row.check_attempts >= MAX_CHECKS
      || (!row.provider_payment_id && now.getTime() - row.created_at.getTime() >= CREATE_RETRY_WINDOW_MS)
      || row.merchant_account_id !== deps.policy.shopId) {
      await client.query(
        `update billing_orders set status = 'needs_reconciliation', confirmation_url = null,
         next_check_at = null, updated_at = $2 where id = $1`, [orderId, now],
      );
      return;
    }
    const retryMs = Math.min(INITIAL_RETRY_MS * (2 ** row.check_attempts), MAX_RETRY_MS);
    await client.query(
      'update billing_orders set check_attempts = check_attempts + 1, next_check_at = $2 where id = $1',
      [orderId, new Date(now.getTime() + retryMs)],
    );
    return row;
  });
}

async function checkDueOrder(deps: BillingDeps, provider: YooKassa, orderId: string): Promise<boolean> {
  const row = await claimCheck(deps, orderId);
  if (!row) return false;
  try {
    if (row.provider_payment_id) {
      await verifyPayment(deps, provider, row, row.provider_payment_id);
    } else {
      const payment = await provider.createPayment({
        orderId: row.id,
        idempotencyKey: row.idempotency_key,
        amountMinor: Number(row.amount_minor),
        returnUrl: row.return_url,
      });
      await applyPayment(deps, row, payment, false);
      if (payment.status === 'succeeded' || payment.status === 'canceled') {
        await verifyPayment(deps, provider, row, payment.id);
      }
    }
  } catch (error) {
    if (!(error instanceof YooKassaError) && !(error instanceof BillingError && error.code === 'unavailable')) throw error;
    await deps.db.query(
      `update billing_orders set status = 'needs_reconciliation', updated_at = $2
       where id = $1 and status = 'creating'`, [row.id, currentTime(deps)],
    );
  }
  return true;
}

export async function reconcileBilling(deps: BillingDeps): Promise<number> {
  if (!enabled(deps)) return 0;
  const provider = billingProvider(deps);
  const due = await deps.db.query<{ id: string }>(
    `select id from billing_orders where next_check_at <= $1 and status in ('creating', 'pending', 'needs_reconciliation')
     order by next_check_at, id limit $2`, [currentTime(deps), RECONCILE_BATCH],
  );
  const processed = await Promise.allSettled(due.rows.map(({ id }) => checkDueOrder(deps, provider, id)));
  // Wait for the complete batch even if one order hits a DB failure, including on shutdown.
  for (const result of processed) if (result.status === 'rejected') throw result.reason;
  return processed.filter((result) => result.status === 'fulfilled' && result.value).length;
}

function assertPayment(deps: BillingDeps, row: BillingRow, payment: YooKassaPayment, expectedId: string): void {
  if (payment.id !== expectedId || (row.provider_payment_id !== null && payment.id !== row.provider_payment_id)
    || payment.orderId.toLowerCase() !== row.id || payment.merchantAccountId !== row.merchant_account_id
    || payment.merchantAccountId !== deps.policy.shopId || payment.amountMinor !== Number(row.amount_minor)
    || payment.currency !== row.currency || (payment.status === 'succeeded' && !payment.paid)) {
    throw new BillingError('unavailable');
  }
}

async function lockedOrder(client: PoolClient, order: BillingRow): Promise<BillingRow> {
  // Keep the lock sequence consistent with order creation, entitlement issuance and account deletion.
  await client.query('select id from users where id = $1 for update', [order.user_id]);
  const { rows: [latest] } = await client.query<BillingRow>(
    'select * from billing_orders where id = $1 and user_id = $2 for update', [order.id, order.user_id],
  );
  if (!latest) throw new BillingError('not_found');
  return latest;
}

async function applyPayment(deps: BillingDeps, order: BillingRow, payment: YooKassaPayment, verified: boolean): Promise<void> {
  await transaction(deps.db, async (client) => {
    const latest = await lockedOrder(client, order);
    assertPayment(deps, latest, payment, payment.id);
    const refunds = await client.query('select 1 from billing_refunds where order_id = $1 limit 1', [order.id]);
    if (refunds.rowCount) return;
    const now = currentTime(deps);
    if (verified && payment.status === 'succeeded' && payment.refundedAmountMinor > 0 && latest.status !== 'refunded') {
      // YooKassa may report a refund total before its notification is delivered.
      // Freeze access now, but only verified refund objects may finalize the order.
      await revokePurchase(client, latest.id, now);
      await client.query(
        `update billing_orders set status = 'needs_reconciliation', provider_payment_id = $2,
         paid_at = coalesce(paid_at, $3), updated_at = $3, confirmation_url = null, next_check_at = null where id = $1`,
        [latest.id, payment.id, now],
      );
      return;
    }
    if (!CHECKABLE.has(latest.status) || latest.paid_at) return;
    if (verified && payment.status === 'succeeded') {
      const { rowCount: active } = await client.query(
        `select 1 from account_access where user_id = $1 and state = 'active' and verified_at is not null`, [order.user_id],
      );
      const snapshot = planSchema.safeParse(latest.snapshot);
      if (!snapshot.success || snapshot.data.key !== latest.plan_key
        || snapshot.data.priceMinor !== Number(latest.amount_minor) || snapshot.data.currency !== latest.currency) {
        throw new BillingError('unavailable');
      }
      if (active) await grantPurchase(client, order.user_id, order.id, snapshot.data, now);
      await client.query(
        `update billing_orders set status = $2, provider_payment_id = $3, paid_at = coalesce(paid_at, $4),
         updated_at = $4, confirmation_url = null, next_check_at = null where id = $1`,
        [order.id, active ? 'succeeded' : 'needs_reconciliation', payment.id, now],
      );
      return;
    }
    const canceled = verified && payment.status === 'canceled';
    if (!canceled && latest.status === 'needs_reconciliation' && !latest.next_check_at) return;
    const confirmationUrl = payment.status === 'pending' ? payment.confirmationUrl ?? latest.confirmation_url : null;
    await client.query(
      `update billing_orders set status = $2, provider_payment_id = $3, confirmation_url = $4, updated_at = $5,
       next_check_at = case when $2 = 'canceled' then null else next_check_at end where id = $1`,
      [order.id, canceled ? 'canceled' : 'pending', payment.id, confirmationUrl, now],
    );
  });
}

async function verifyPayment(deps: BillingDeps, provider: YooKassa, row: BillingRow, paymentId: string) {
  if (row.merchant_account_id !== deps.policy.shopId) throw new BillingError('unavailable');
  const payment = await provider.getPayment(paymentId);
  assertPayment(deps, row, payment, paymentId);
  await applyPayment(deps, row, payment, true);
}

export async function refreshBillingOrder(deps: BillingDeps, userId: string, id: string) {
  const provider = billingProvider(deps);
  const row = await ownerOrder(deps.db, userId, id);
  if (!CHECKABLE.has(row.status)) return { order: orderView(row, true) };
  const now = currentTime(deps);
  const { rowCount } = await deps.db.query(
    `update billing_orders set refresh_at = $3 where id = $1 and user_id = $2
     and (refresh_at is null or refresh_at <= $4)`, [id, userId, now, new Date(now.getTime() - REFRESH_INTERVAL_MS)],
  );
  if (!rowCount) throw new BillingError('throttled');
  try {
    if (!row.provider_payment_id) await checkDueOrder(deps, provider, id);
    else if (!row.paid_at) await verifyPayment(deps, provider, row, row.provider_payment_id);
  } catch (error) {
    if (error instanceof YooKassaError) throw new BillingError('unavailable');
    throw error;
  }
  return readBillingOrder(deps, userId, id);
}

export type BillingNotification =
  | { type: 'payment'; id: string; orderId?: string }
  | { type: 'refund'; id: string; paymentId: string };

async function verifyRefund(deps: BillingDeps, provider: YooKassa, row: BillingRow, refundId: string, paymentId: string) {
  const existing = await deps.db.query('select 1 from billing_refunds where provider_refund_id = $1 and order_id = $2', [refundId, row.id]);
  if (existing.rowCount) return;
  const refund = await provider.getRefund(refundId);
  if (refund.id !== refundId || refund.paymentId !== paymentId || refund.status !== 'succeeded'
    || refund.currency !== row.currency || refund.amountMinor <= 0 || refund.amountMinor > Number(row.amount_minor)) {
    throw new BillingError('unavailable');
  }
  const payment = await provider.getPayment(paymentId);
  assertPayment(deps, row, payment, paymentId);
  if (payment.status !== 'succeeded') throw new BillingError('unavailable');
  await transaction(deps.db, async (client) => {
    const latest = await lockedOrder(client, row);
    assertPayment(deps, latest, payment, paymentId);
    const now = currentTime(deps);
    const { rowCount } = await client.query(
      `insert into billing_refunds (provider_refund_id, order_id, amount_minor, created_at)
       values ($1, $2, $3, $4) on conflict (provider_refund_id) do nothing`, [refund.id, latest.id, refund.amountMinor, now],
    );
    if (!rowCount) {
      const known = await client.query('select 1 from billing_refunds where provider_refund_id = $1 and order_id = $2', [refund.id, latest.id]);
      if (!known.rowCount) throw new BillingError('unavailable');
      return;
    }
    const { rows: [total] } = await client.query<{ amount: string }>(
      'select sum(amount_minor) as amount from billing_refunds where order_id = $1', [latest.id],
    );
    const refunded = BigInt(total!.amount);
    const amount = BigInt(latest.amount_minor);
    if (refunded > amount) throw new BillingError('unavailable');
    await revokePurchase(client, latest.id, now);
    await client.query(
      `update billing_orders set status = $2, paid_at = coalesce(paid_at, $3), updated_at = $3,
       confirmation_url = null, next_check_at = null where id = $1`,
      [latest.id, refunded === amount ? 'refunded' : 'needs_reconciliation', now],
    );
  });
}

export async function processBillingNotification(deps: BillingDeps, notification: BillingNotification) {
  const provider = billingProvider(deps);
  const paymentId = notification.type === 'payment' ? notification.id : notification.paymentId;
  const { rows: [row] } = await deps.db.query<BillingRow>(
    `select * from billing_orders where provider_payment_id = $1
      or (provider_payment_id is null and id = $2)
      order by (provider_payment_id is null) limit 1`,
    [paymentId, notification.type === 'payment' ? notification.orderId ?? null : null],
  );
  if (!row) throw new BillingError('not_found');
  if (row.merchant_account_id !== deps.policy.shopId) throw new BillingError('unavailable');
  try {
    if (notification.type === 'refund') await verifyRefund(deps, provider, row, notification.id, paymentId);
    else await verifyPayment(deps, provider, row, paymentId);
  } catch (error) {
    if (error instanceof YooKassaError) throw new BillingError('unavailable');
    throw error;
  }
}
