import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Db } from '../src/db.js';
import { insertUser, testDb } from './helpers/db.js';
import { commercialTestEnv } from './helpers/commercial.js';
import { loadCommercialPolicy, setCommercialPolicy, type CommercialPolicy } from '../src/commercial-policy.js';
import {
  ensureTrial, grantPurchase, readEntitlements, reserveUsage, revokePurchase, settleUsage,
  reconcileUsage, syncCommercialPlans,
} from '../src/entitlements.js';

describe('durable commercial access', () => {
  let db: Db, drop: () => Promise<void>, user: string, policy: CommercialPolicy;
  beforeEach(async () => {
    ({ db, drop } = await testDb());
    policy = loadCommercialPolicy(commercialTestEnv());
    setCommercialPolicy(db, policy);
    user = await insertUser(db, 'paid');
    await db.query(`insert into account_access (user_id,state,verified_at,consent_version,consented_at,created_at,updated_at)
      values ($1,'active',now(),$2,now(),now(),now())`, [user, policy.policyVersion]);
    await syncCommercialPlans(db, policy);
    await ensureTrial(db, user, new Date(), policy);
  });
  afterEach(async () => { await drop(); });
  const claim = (key: string) => reserveUsage(db, { userId: user, kind: 'review_jobs', operationKey: key });
  it('issues one trial only, rejects concurrent overspend and settles exactly once', async () => {
    await Promise.all([1, 2].map(() => ensureTrial(db, user, new Date(), policy)));
    expect((await db.query('select * from access_grants')).rowCount).toBe(1);
    const results = await Promise.allSettled([claim('first'), claim('second')]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const good = results.find(r => r.status === 'fulfilled')!;
    if (good.status !== 'fulfilled') throw new Error();
    const ticket = good.value!;
    const duplicate = await claim(results[0] === good ? 'first' : 'second');
    expect(duplicate).toMatchObject({ id: ticket.id, duplicate: true });
    await Promise.all([1, 2].map(() => settleUsage(db, user, ticket.id, 1)));
    await settleUsage(db, user, ticket.id, 0);
    expect((await readEntitlements(db, user))?.remaining.review_jobs).toBe(0);
    await expect(claim('third')).rejects.toMatchObject({ code: 'access_denied' });
  });
  it('authorizes only after consent and within grant, model and global spend limits', async () => {
    const request = { userId: user, kind: 'text_requests' as const, operationKey: 't', modelKey: 'unlisted' };
    await expect(reserveUsage(db, request)).rejects.toMatchObject({ code: 'access_denied' });
    policy.dailyBudgetMicros = 999;
    await expect(claim('daily')).rejects.toMatchObject({ code: 'access_denied' });
    policy.dailyBudgetMicros = 1000;
    const ticket = await claim('daily');
    await settleUsage(db, user, ticket!.id, 0);
    expect((await readEntitlements(db, user))?.remaining.review_jobs).toBe(1);
    await db.query("update account_access set consent_version='older'");
    await expect(claim('no-consent')).rejects.toMatchObject({ code: 'access_denied' });
    expect((await db.query('select estimated_micros from provider_budget_days')).rows[0].estimated_micros).toBe('0');
  });
  it('charges actual audio seconds once, counts both channels in budget; crashes never give duplicate credit', async () => {
    const audio = (key: string) => reserveUsage(db, { userId: user, kind: 'live_seconds',
      operationKey: key, modelKey: 'fake-speech', units: 8 });
    const a = await audio('epoch1');
    await settleUsage(db, user, a!.id, 3);
    const b = await audio('epoch2');
    await db.query("update usage_reservations set expires_at=now()-interval '1 second' where id=$1", [b!.id]);
    await reconcileUsage(db);
    await settleUsage(db, user, b!.id, 0);
    expect((await readEntitlements(db, user))?.remaining.live_seconds).toBe(889);
    expect((await db.query('select estimated_micros from provider_budget_days')).rows[0].estimated_micros).toBe('22000');
  });
  it('queues renewals without overlapping paid time; refund never erases an unrelated grant', async () => {
    const order = async () => {
      const id = randomUUID();
      await db.query(`insert into billing_orders
        (id,user_id,plan_key,client_request_id,idempotency_key,amount_minor,currency,snapshot,status,merchant_account_id,return_url)
        values ($1,$2,'start',$3,$4,$5,'RUB',$6,'succeeded','123','https://example.test')`,
      [id, user, randomUUID(), randomUUID(), policy.plans.start.priceMinor, policy.plans.start]);
      const client = await db.connect();
      try {
        await client.query('begin');
        await grantPurchase(client, user, id, policy.plans.start, new Date());
        await client.query('commit');
      } finally { client.release(); }
      return id;
    };
    await Promise.all([order(), order()]);
    const { rows } = await db.query("select * from access_grants where kind='purchase' order by starts_at");
    expect(rows[0].ends_at).toEqual(rows[1].starts_at);
    await revokePurchase(db, rows[1].order_id, new Date());
    expect((await readEntitlements(db, user))?.key).toBe('start');
    await revokePurchase(db, rows[0].order_id, new Date());
    expect((await readEntitlements(db, user))?.key).toBe('trial');
  });
});
