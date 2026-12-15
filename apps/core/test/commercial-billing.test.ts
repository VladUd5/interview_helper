import { randomUUID } from 'node:crypto';
import { generateKeyPair } from '@ia/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSigner } from '../src/auth/tokens.js';
import { reconcileBilling, type BillingDeps } from '../src/billing.js';
import { registerBillingRoutes, registerPaymentWebhook } from '../src/billing-routes.js';
import { createYooKassa } from '../src/billing-yookassa.js';
import { loadCommercialPolicy, setCommercialPolicy, type CommercialPolicy } from '../src/commercial-policy.js';
import { loadCoreConfig } from '../src/config.js';
import type { Db } from '../src/db.js';
import { syncCommercialPlans } from '../src/entitlements.js';
import { createCoreApp } from '../src/http.js';
import { commercialTestEnv } from './helpers/commercial.js';
import { insertUser, testDb } from './helpers/db.js';

const shopId = '123456';
const shopSecret = 'local-nonmerchant-test-value';
const returnUrl = 'https://cabinet.example.test/cabinet?section=billing';

function payment(orderId: string, overrides: Record<string, unknown> = {}) {
  return {
    id: 'provider-payment',
    status: 'pending',
    paid: false,
    amount: { value: '990.01', currency: 'RUB' },
    recipient: { account_id: shopId },
    metadata: { order_id: orderId },
    confirmation: { type: 'redirect', confirmation_url: 'https://yoomoney.ru/checkout/fixture' },
    ...overrides,
  };
}

describe('YooKassa HTTP adapter', () => {
  it('sends only the merchant-configured money and return URL to the fixed API', async () => {
    const orderId = randomUUID();
    const idempotencyKey = randomUUID();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(payment(orderId)));
    const provider = createYooKassa({ shopId, shopSecret, fetch });

    expect(await provider.createPayment({ orderId, idempotencyKey, amountMinor: 99001, returnUrl }))
      .toMatchObject({ amountMinor: 99001, orderId, confirmationUrl: 'https://yoomoney.ru/checkout/fixture' });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://api.yookassa.ru/v3/payments');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    const headers = new Headers(init?.headers);
    expect(headers.get('Authorization')).toBe(`Basic ${Buffer.from(`${shopId}:${shopSecret}`).toString('base64')}`);
    expect(headers.get('Idempotence-Key')).toBe(idempotencyKey);
    expect(JSON.parse(String(init?.body))).toEqual({
      amount: { value: '990.01', currency: 'RUB' },
      capture: true,
      confirmation: { type: 'redirect', return_url: returnUrl },
      description: 'GhostTalk',
      metadata: { order_id: orderId },
    });
  });

  it.each([
    'http://yoomoney.ru/checkout', 'https://yoomoney.ru.evil.test/', 'https://yoomoney.ru@evil.test/',
    'https://name@yoomoney.ru/', 'https://yoomoney.ru:444/checkout', 'https://evil.test/',
  ])('does not expose an untrusted confirmation URL (%s)', async (confirmationUrl) => {
    const orderId = randomUUID();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(payment(orderId, {
      confirmation: { type: 'redirect', confirmation_url: confirmationUrl },
    })));
    const provider = createYooKassa({ shopId, shopSecret, fetch });
    expect((await provider.getPayment('provider-payment')).confirmationUrl).toBeNull();
  });

  it('rejects missing credentials, malformed IDs, invalid amounts, and transport failures safely', async () => {
    expect(() => createYooKassa({ shopId, shopSecret: '' })).toThrow();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(payment(randomUUID(), { amount: { value: '0.001', currency: 'RUB' } })))
      .mockRejectedValueOnce(new Error('private detail'));
    const provider = createYooKassa({ shopId, shopSecret, fetch });
    await expect(provider.getPayment('../refunds')).rejects.toThrow();
    await expect(provider.getPayment('provider-payment')).rejects.toMatchObject({ code: 'invalid_response' });
    await expect(provider.getRefund('provider-refund')).rejects.toMatchObject({ code: 'unavailable' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('rejects sandbox payments and oversized responses', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(payment(randomUUID(), { test: true })))
      .mockResolvedValueOnce(Response.json({ details: 'a'.repeat(65_537) }));
    const provider = createYooKassa({ shopId, shopSecret, fetch });
    await expect(provider.getPayment('provider-payment')).rejects.toMatchObject({ code: 'invalid_response' });
    await expect(provider.getRefund('provider-refund')).rejects.toMatchObject({ code: 'invalid_response' });
  });
});

type RemotePayment = ReturnType<typeof payment>;
interface LocalOrder {
  id: string;
  status: string;
  confirmationUrl: string | null;
  amountMinor: number;
}

function gateway(policy: CommercialPolicy) {
  const payments = new Map<string, RemotePayment>();
  const refunds = new Map<string, unknown>();
  const submissions: Array<{ key: string | null; body: Record<string, unknown> }> = [];
  const events: string[] = [];
  let failPost: 'timeout' | 'upstream' | null = null;
  let failGet = false;
  let holdPaymentRead: (() => Promise<void>) | undefined;
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe('https://api.yookassa.ru');
    events.push(`${init?.method} ${url.pathname}`);
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      const key = new Headers(init.headers).get('Idempotence-Key');
      submissions.push({ key, body });
      if (failPost === 'upstream') {
        failPost = null;
        return new Response('private upstream detail', { status: 503 });
      }
      const orderId = body.metadata.order_id as string;
      const id = `payment-${orderId}`;
      const result = payments.get(id) ?? payment(orderId, { id, amount: body.amount });
      payments.set(id, result);
      if (failPost === 'timeout') {
        failPost = null;
        throw new DOMException('private timeout detail', 'TimeoutError');
      }
      return Response.json(result);
    }
    if (failGet) return new Response('private upstream detail', { status: 503 });
    const id = url.pathname.split('/').at(-1)!;
    const isRefund = url.pathname.startsWith('/v3/refunds/');
    const result = (isRefund ? refunds : payments).get(id);
    if (!isRefund && holdPaymentRead) {
      const hold = holdPaymentRead;
      holdPaymentRead = undefined;
      await hold();
    }
    return result ? Response.json(result) : new Response(null, { status: 404 });
  });
  return {
    provider: createYooKassa({ shopId: policy.shopId, shopSecret: policy.shopSecret, fetch }),
    payments, refunds, submissions, events,
    failNextPost: (reason: 'timeout' | 'upstream') => { failPost = reason; },
    failReads: (fail: boolean) => { failGet = fail; },
    pauseNextPaymentRead() {
      let release!: () => void;
      let signalArrived!: () => void;
      const arrived = new Promise<void>((resolve) => { signalArrived = resolve; });
      const wait = new Promise<void>((resolve) => { release = resolve; });
      holdPaymentRead = () => {
        signalArrived();
        return wait;
      };
      return { arrived, release };
    },
  };
}

describe('commercial billing with isolated PostgreSQL and injected HTTP', () => {
  let db: Db;
  let drop: () => Promise<void>;
  let app: FastifyInstance;
  let deps: BillingDeps;
  let remote: ReturnType<typeof gateway>;
  let customer: string;
  let other: string;
  let nowMs: number;

  beforeEach(async () => {
    ({ db, drop } = await testDb());
    const policy = loadCommercialPolicy(commercialTestEnv());
    setCommercialPolicy(db, policy);
    await syncCommercialPlans(db, policy);
    customer = await insertUser(db, 'billing-customer');
    other = await insertUser(db, 'billing-other');
    nowMs = Date.now();
    await db.query(
      `insert into account_access(user_id,state,verified_at,consent_version,consented_at,created_at,updated_at)
       values ($1,'active',now(),$3,now(),now(),now()),($2,'active',now(),$3,now(),now(),now())`,
      [customer, other, policy.policyVersion],
    );
    remote = gateway(policy);
    deps = { db, policy, provider: remote.provider, now: () => new Date(nowMs) };
    app = Fastify();
    registerBillingRoutes(app, {
      ...deps, currentUser: async (cookie) => cookie === customer || cookie === other ? { id: cookie } : undefined,
    });
    registerPaymentWebhook(app, deps);
  });

  afterEach(async () => {
    await app?.close();
    await drop?.();
  });

  const create = (requestId = randomUUID(), who = customer, extras = {}) => app.inject({
    method: 'POST', url: '/billing/orders', headers: { cookie: who },
    payload: { planKey: 'start', requestId, ...extras },
  });
  const read = (order: LocalOrder, who = customer) => app.inject({
    method: 'GET', url: `/billing/orders/${order.id}`, headers: { cookie: who },
  });
  const refresh = (order: LocalOrder, who = customer) => app.inject({
    method: 'POST', url: `/billing/orders/${order.id}/refresh`, headers: { cookie: who },
  });
  const orderFrom = (reply: { json(): { order: LocalOrder } }): LocalOrder => reply.json().order;
  const payId = (order: LocalOrder): string => `payment-${order.id}`;
  const success = (order: LocalOrder, overrides = {}) => remote.payments.set(
    payId(order), payment(order.id, { id: payId(order), status: 'succeeded', paid: true, ...overrides }),
  );
  const notify = (order: LocalOrder, overrides = {}) => app.inject({
    method: 'POST', url: '/webhooks/yookassa', payload: {
      type: 'notification', event: 'payment.succeeded',
      object: { id: payId(order), metadata: { order_id: order.id }, status: 'succeeded', paid: true, ...overrides },
    },
  });
  const refundNotice = (order: LocalOrder, refundId: string) => app.inject({
    method: 'POST', url: '/webhooks/yookassa',
    payload: { type: 'notification', event: 'refund.succeeded', object: { id: refundId, payment_id: payId(order) } },
  });
  const refund = (order: LocalOrder, id: string, value: string, overrides = {}) => remote.refunds.set(id, {
    id, payment_id: payId(order), status: 'succeeded', amount: { value, currency: 'RUB' }, ...overrides,
  });
  async function grants(order: LocalOrder) {
    return (await db.query(
      'select revoked_at, snapshot, starts_at, ends_at from access_grants where order_id = $1', [order.id],
    )).rows;
  }

  it('uses immutable server price, accepts duplicate checkout, and does not disclose other accounts or internal fields', async () => {
    const key = randomUUID();
    expect((await create(key, customer, { amountMinor: 1 })).statusCode).toBe(400);
    expect((await create(key, customer, { returnUrl: 'https://evil.example.test' })).statusCode).toBe(400);
    expect((await create(key, '')).statusCode).toBe(401);
    const first = await create(key);
    expect(first.statusCode).toBe(200);
    const order = orderFrom(first);
    expect(order).toMatchObject({ status: 'pending', amountMinor: 99001, confirmationUrl: 'https://yoomoney.ru/checkout/fixture' });
    expect(first.body).not.toContain('provider_payment_id');
    expect(first.body).not.toContain(deps.policy.shopSecret);
    expect(remote.submissions[0]?.body.confirmation).toEqual({ type: 'redirect', return_url: 'https://cabinet.example.test/cabinet#billing' });
    deps.policy.plans.start = { ...deps.policy.plans.start, priceMinor: 123456 };
    expect(orderFrom(await create(key)).id).toBe(order.id);
    expect((await create(key, customer, { planKey: 'pro' })).statusCode).toBe(409);
    expect(remote.submissions).toHaveLength(1);
    expect((await read(order, other)).statusCode).toBe(404);
    expect((await refresh(order, other)).statusCode).toBe(404);
    const billing = await app.inject({ url: '/billing', headers: { cookie: other } });
    expect(billing.json().orders).toEqual([]);
    success(order);
    expect((await notify(order)).statusCode).toBe(200);
    expect((await grants(order))[0]?.snapshot.priceMinor).toBe(99001);
  });

  it('fails closed with checkout disabled or missing provider configuration and requires current verified consent', async () => {
    const existing = orderFrom(await create());
    expect(existing.confirmationUrl).not.toBeNull();
    const baselineEvents = [...remote.events];
    deps.policy.billingEnabled = false;
    expect((await create()).statusCode).toBe(503);
    expect(orderFrom(await read(existing)).confirmationUrl).toBeNull();
    const billing = await app.inject({ url: '/billing', headers: { cookie: customer } });
    expect(billing.json()).toMatchObject({ billingEnabled: false, checkoutUrl: null, orders: [{ confirmationUrl: null }] });
    deps.policy.billingEnabled = true;
    const secret = deps.policy.shopSecret;
    deps.policy.shopSecret = '';
    expect((await create()).statusCode).toBe(503);
    deps.policy.shopSecret = secret;
    await db.query('update account_access set consent_version = $2 where user_id = $1', [customer, 'previous-version']);
    expect((await create()).statusCode).toBe(403);
    expect(remote.events).toEqual(baselineEvents);
    expect((await db.query('select id from billing_orders')).rowCount).toBe(1);
  });

  it('coalesces concurrent checkout and applies only one grant across concurrent verified webhooks and refresh', async () => {
    const key = randomUUID();
    const creates = await Promise.all([create(key), create(key), create(key)]);
    const order = orderFrom(creates[0]!);
    expect(new Set(creates.map(orderFrom).map((item) => item.id))).toEqual(new Set([order.id]));
    expect(remote.submissions).toHaveLength(1);
    expect((await notify(order)).statusCode).toBe(200);
    expect(await grants(order)).toEqual([]);
    success(order);
    const replies = await Promise.all([notify(order), refresh(order), notify(order)]);
    expect(replies.map((reply) => reply.statusCode)).toEqual([200, 200, 200]);
    expect(orderFrom(await read(order)).status).toBe('succeeded');
    expect(await grants(order)).toHaveLength(1);
    remote.payments.set(payId(order), payment(order.id, { id: payId(order), status: 'canceled' }));
    expect((await notify(order)).statusCode).toBe(200);
    expect(orderFrom(await read(order)).status).toBe('succeeded');
    expect(await grants(order)).toHaveLength(1);
  });

  it('does not grant from browser return, fake merchant, metadata, amount, currency, or unpaid state', async () => {
    const order = orderFrom(await create());
    expect((await app.inject({ url: `/billing?status=succeeded&orderId=${order.id}`, headers: { cookie: customer } })).statusCode).toBe(400);
    expect((await notify(order, { id: 'unknown-payment', metadata: { order_id: randomUUID() } })).statusCode).toBe(404);
    const providerCalls = remote.events.length;
    expect((await notify(order, { id: '../payments' })).statusCode).toBe(400);
    expect(remote.events).toHaveLength(providerCalls);
    for (const failure of [
      { recipient: { account_id: '999999' } },
      { metadata: { order_id: randomUUID() } },
      { amount: { value: '990.00', currency: 'RUB' } },
      { amount: { value: '990.01', currency: 'USD' } },
      { paid: false },
      { id: 'wrong-provider-id' },
    ]) {
      success(order, failure);
      expect((await notify(order)).statusCode).toBe(503);
    }
    expect(await grants(order)).toEqual([]);
    expect(orderFrom(await read(order)).status).toBe('pending');
    remote.payments.set(payId(order), payment(order.id, { id: payId(order), status: 'canceled' }));
    expect((await notify(order)).statusCode).toBe(200);
    expect(orderFrom(await read(order)).status).toBe('canceled');
    expect(orderFrom(await read(order)).confirmationUrl).toBeNull();
    expect(await grants(order)).toEqual([]);
  });

  it('recovers a timeout after restart with the original body/key, but never creates after the idempotency window', async () => {
    remote.failNextPost('timeout');
    const first = await create();
    expect(first.statusCode).toBe(202);
    const order = orderFrom(first);
    expect(order.status).toBe('needs_reconciliation');
    success(order);
    remote.failReads(true);
    nowMs += 16_000;
    const restarted = { ...deps };
    expect(await reconcileBilling(restarted)).toBe(1);
    expect(remote.submissions).toHaveLength(2);
    expect(remote.submissions[1]).toEqual(remote.submissions[0]);
    expect(await grants(order)).toEqual([]);
    remote.failReads(false);
    nowMs += 31_000;
    expect(await reconcileBilling(restarted)).toBe(1);
    expect(await grants(order)).toHaveLength(1);
    expect(remote.submissions).toHaveLength(2);

    remote.failNextPost('upstream');
    const expired = orderFrom(await create());
    nowMs += 24 * 60 * 60_000;
    await reconcileBilling(restarted);
    expect(remote.submissions).toHaveLength(3);
    expect(orderFrom(await read(expired)).status).toBe('needs_reconciliation');
    expect((await refresh(expired)).statusCode).toBe(200);
    expect(remote.submissions).toHaveLength(3);
  });

  it('throttles repeated owner refresh and gives retryable responses for failed webhook verification', async () => {
    const order = orderFrom(await create());
    remote.failReads(true);
    expect((await notify(order)).statusCode).toBe(503);
    expect((await refresh(order)).statusCode).toBe(503);
    expect((await refresh(order)).statusCode).toBe(429);
    remote.failReads(false);
    nowMs += 16_000;
    expect((await refresh(order)).statusCode).toBe(200);
    expect(await grants(order)).toEqual([]);
  });

  it('verifies a webhook against a known local order before the provider ID is stored', async () => {
    remote.failNextPost('timeout');
    const order = orderFrom(await create());
    expect(order.status).toBe('needs_reconciliation');
    success(order);
    expect((await notify(order, { metadata: { order_id: randomUUID() } })).statusCode).toBe(404);
    expect((await notify(order)).statusCode).toBe(200);
    expect(orderFrom(await read(order)).status).toBe('succeeded');
    expect(await grants(order)).toHaveLength(1);
    expect(remote.submissions).toHaveLength(1);
  });

  it('returns only own orders after an owner-bound history cursor', async () => {
    const mine = await Promise.all(Array.from({ length: 21 }, () => create()));
    const foreign = orderFrom(await create(randomUUID(), other));
    const list = (cursor?: string) => app.inject({
      url: cursor ? `/billing?cursor=${cursor}` : '/billing', headers: { cookie: customer },
    });
    expect(mine.every((reply) => reply.statusCode === 200)).toBe(true);
    const first = (await list()).json();
    expect(first.orders).toHaveLength(20);
    const second = (await list(first.nextCursor)).json();
    expect(second.orders).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.orders, ...second.orders].map((order: LocalOrder) => order.id)))
      .toEqual(new Set(mine.map(orderFrom).map((order) => order.id)));
    expect((await list(foreign.id)).json().orders).toEqual([]);
  });

  it('applies full and partial refunds once, and cannot regrant after a stale payment notification', async () => {
    const order = orderFrom(await create());
    success(order);
    expect((await notify(order)).statusCode).toBe(200);
    refund(order, 'refund-part', '100.00', { payment_id: 'not-this-payment' });
    expect((await refundNotice(order, 'refund-part')).statusCode).toBe(503);
    expect((await grants(order))[0]?.revoked_at).toBeNull();

    refund(order, 'refund-part', '100.00');
    const duplicates = await Promise.all([refundNotice(order, 'refund-part'), refundNotice(order, 'refund-part')]);
    expect(duplicates.map((reply) => reply.statusCode)).toEqual([200, 200]);
    expect(orderFrom(await read(order)).status).toBe('needs_reconciliation');
    expect((await grants(order))[0]?.revoked_at).toBeInstanceOf(Date);
    expect((await notify(order)).statusCode).toBe(200);
    expect(orderFrom(await read(order)).status).toBe('needs_reconciliation');

    refund(order, 'refund-rest', '890.01');
    expect((await refundNotice(order, 'refund-rest')).statusCode).toBe(200);
    expect((await refundNotice(order, 'refund-rest')).statusCode).toBe(200);
    expect((await notify(order)).statusCode).toBe(200);
    expect(await grants(order)).toHaveLength(1);
    expect(orderFrom(await read(order)).status).toBe('refunded');
    expect((await db.query('select provider_refund_id from billing_refunds')).rowCount).toBe(2);
  });

  it('denies a grant when the verified payment already has a refund and waits for the verified refund object', async () => {
    const order = orderFrom(await create());
    success(order, { refunded_amount: { value: '990.01', currency: 'RUB' } });
    expect((await notify(order)).statusCode).toBe(200);
    expect(orderFrom(await read(order)).status).toBe('needs_reconciliation');
    success(order);
    expect((await notify(order)).statusCode).toBe(200);
    expect(await grants(order)).toEqual([]);
    refund(order, 'full-refund', '990.01');
    expect((await refundNotice(order, 'full-refund')).statusCode).toBe(200);
    expect(orderFrom(await read(order)).status).toBe('refunded');
  });

  it('does not issue a grant if a verified full refund commits before an in-flight payment verification', async () => {
    const order = orderFrom(await create());
    success(order);
    const { arrived, release } = remote.pauseNextPaymentRead();
    const inFlightWebhook = notify(order);
    try {
      await arrived;
      refund(order, 'refund-wins', '990.01');
      expect((await refundNotice(order, 'refund-wins')).statusCode).toBe(200);
    } finally {
      release();
      await inFlightWebhook;
    }
    expect(await grants(order)).toEqual([]);
    expect(orderFrom(await read(order)).status).toBe('refunded');
  });

  it('serves checkout through cabinet session and CSRF, accepts an independent webhook, and shows the same paid grant on desktop', async () => {
    const nodeSecret = 'billing-integration-node-secret';
    const config = loadCoreConfig(commercialTestEnv({
      NODE_SECRET: nodeSecret, SMTP_URL: 'smtp://not-used.test:25',
    }));
    const signer = await createSigner((await generateKeyPair()).privatePem);
    const outbox: string[] = [];
    const core = createCoreApp({
      db, config, signer, now: () => nowMs, log: pino({ level: 'silent' }),
      mailer: { sendCode: async (_email, code) => { outbox.push(code); } },
      paymentProvider: remote.provider,
    });
    try {
      const email = 'checkout-flow@example.test';
      const csrf = { 'x-cabinet-request': '1' };
      const start = await core.inject({ method: 'POST', url: '/cabinet/api/auth/start', headers: csrf, payload: { email } });
      expect(start.statusCode).toBe(200);
      const confirmed = await core.inject({
        method: 'POST', url: '/cabinet/api/auth/confirm', headers: csrf, payload: { email, code: outbox.at(-1) },
      });
      expect(confirmed.statusCode).toBe(200);
      const cookie = confirmed.cookies[0]!;
      const headers = { ...csrf, cookie: `${cookie.name}=${cookie.value}` };
      const checkout = { method: 'POST' as const, url: '/cabinet/api/billing/orders', payload: { planKey: 'start', requestId: randomUUID() } };
      expect((await core.inject({ ...checkout, headers: { cookie: headers.cookie } })).statusCode).toBe(403);
      expect((await core.inject({ ...checkout, headers })).statusCode).toBe(403);
      expect((await core.inject({
        method: 'POST', url: '/cabinet/api/account/consent', headers, payload: { version: config.commercial.policyVersion },
      })).statusCode).toBe(200);
      const created = await core.inject({ ...checkout, headers });
      expect(created.statusCode).toBe(200);
      const order = orderFrom(created);
      success(order);
      const callback = await core.inject({
        method: 'POST', url: '/webhooks/yookassa', payload: {
          type: 'notification', event: 'payment.succeeded', object: { id: payId(order) },
        },
      });
      expect(callback.statusCode).toBe(200);
      expect(callback.headers['access-control-allow-origin']).toBeUndefined();
      expect((await core.inject({ url: '/desktop/v1/billing' })).statusCode).toBe(401);

      nowMs += 61_000;
      const internal = { 'x-node-secret': nodeSecret };
      expect((await core.inject({ method: 'POST', url: '/internal/auth/start', headers: internal, payload: { email } })).statusCode).toBe(200);
      const desktopToken = await core.inject({
        method: 'POST', url: '/internal/auth/confirm', headers: internal, payload: { email, code: outbox.at(-1) },
      });
      expect(desktopToken.statusCode).toBe(200);
      const desktop = await core.inject({
        url: '/desktop/v1/billing', headers: { authorization: `Bearer ${desktopToken.json().token}` },
      });
      const cabinet = await core.inject({ url: '/cabinet/api/billing', headers });
      expect(desktop.statusCode).toBe(200);
      expect(cabinet.statusCode).toBe(200);
      expect(desktop.json()).toEqual(cabinet.json());
      expect(desktop.json()).toMatchObject({
        mode: 'commercial', checkoutUrl: 'https://cabinet.example.test/cabinet#billing',
        entitlements: { key: 'start' },
        orders: [{ id: order.id, status: 'succeeded', confirmationUrl: null }],
      });
      expect(await grants(order)).toHaveLength(1);
    } finally {
      await core.close();
    }
  });
});
