import { randomUUID } from 'node:crypto';
import { generateKeyPair } from '@ia/shared';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertAccountAccess, issueAccountSession } from '../src/account-access.js';
import { createSigner } from '../src/auth/tokens.js';
import { loadCoreConfig } from '../src/config.js';
import type { Db } from '../src/db.js';
import { ensureTrial, readEntitlements } from '../src/entitlements.js';
import { createCoreApp } from '../src/http.js';
import { commercialTestEnv } from './helpers/commercial.js';
import { insertUser, testDb } from './helpers/db.js';

const secret = 'runtime-node-test-secret';
const speech = { kind: 'speech', key: 'fake-speech', model: 'stt-fixture', provider: 'stub' };
const alternative = { kind: 'text', key: 'fake-backup', model: 'text-alternative', provider: 'stub' };
const text = { kind: 'text', key: 'fake-smart', model: 'text-fixture', provider: 'stub' };

describe('Core runtime usage against PostgreSQL', () => {
  let app: ReturnType<typeof createCoreApp>, db: Db, drop: () => Promise<void>;
  let userId: string, meetingId: string, runtimeId: string, opId: string, token: string, now: number;

  beforeEach(async () => {
    ({ db, drop } = await testDb());
    now = Date.now();
    const config = loadCoreConfig(commercialTestEnv({ NODE_SECRET: secret, BILLING_ENABLED: 'false' }));
    config.commercial.plans.trial.limits.live_seconds = 3;
    config.commercial.plans.trial.limits.text_requests = 1;
    const signer = await createSigner((await generateKeyPair()).privatePem);
    app = createCoreApp({ db, signer, config, mailer: { sendCode: async () => undefined },
      log: pino({ level: 'silent' }), now: () => now });
    await app.ready();
    userId = await insertUser(db, 'runtime-owner');
    await db.query(
      "insert into account_access (user_id,state,verified_at,consent_version,consented_at,created_at,updated_at) values ($1,'active',now(),$2,now(),now(),now())",
      [userId, config.commercial.policyVersion]);
    const user = await assertAccountAccess(db, userId, { requireConsent: true });
    token = await issueAccountSession(db, db, signer, user, new Date(now), config.tokenTtlMs, false);
    await ensureTrial(db, userId, new Date(now), config.commercial);
    meetingId = randomUUID(); runtimeId = randomUUID(); opId = randomUUID();
    await db.query(
      `insert into meetings (id,user_id,title,started_at,state,last_event_at,session_epoch,session_runtime_id,session_snapshot)
       values ($1,$2,'Fixture',now(),'active',now(),1,$3,$4)`, [meetingId, userId, runtimeId, { models: {
        speech, fast: text, text: { primary: text, fallbacks: [text, text] }, vision: { primary: text, fallbacks: [text, text] },
      } }]);
    await db.query(
      `insert into meeting_permissions (user_id,op_id,operation,policy_version,acknowledged_at,meeting_id,session_epoch)
       values ($1,$2,'start',$3,now(),$4,1)`, [userId, opId, config.commercial.policyVersion, meetingId]);
    for (const route of [text, speech, alternative]) await db.query(
      'insert into catalog_models (key,kind,provider,model,title) values ($1,$2,$3,$4,$1)',
      [route.key, route.kind, route.provider, route.model]);
  });

  afterEach(async () => { await app?.close(); await drop?.(); });

  const scope = () => ({ userId, meetingId, runtimeId, epoch: 1 });
  const api = (path: string, payload: object, auth: string | null = token) => app.inject({
    method: 'POST', url: `/internal/runtime/${path}`,
    headers: { 'x-node-secret': secret, ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, payload,
  });
  const reserve = (route: typeof text, key = randomUUID(), seconds?: number, overriddenScope: object = scope()) =>
    api('reserve', { scope: overriddenScope, route, operationKey: key, ...(seconds === undefined ? {} : { seconds }) });

  it('checks service auth, bearer session, consent, capture acknowledgment, route and epoch before reserving', async () => {
    expect((await app.inject('/internal/runtime/mode')).statusCode).toBe(401);
    expect((await app.inject({ url: '/internal/runtime/mode', headers: { 'x-node-secret': secret } })).json())
      .toEqual({ mode: 'commercial', runtimeVersion: 1 });
    expect((await api('reserve', { scope: scope(), route: text, operationKey: randomUUID() }, null)).statusCode).toBe(403);
    expect((await reserve({ ...text, model: 'unapproved-upstream' })).statusCode).toBe(403);
    expect((await reserve(alternative)).statusCode).toBe(403);
    expect((await reserve(text, undefined, undefined, { ...scope(), epoch: 2 })).statusCode).toBe(403);
    expect((await reserve(text, undefined, undefined, { ...scope(), runtimeId: randomUUID() })).statusCode).toBe(403);
    expect((await reserve(text, undefined, undefined, { ...scope(), userId: randomUUID() })).statusCode).toBe(403);
    await db.query("update meeting_permissions set policy_version='superseded'");
    expect((await reserve(text)).statusCode).toBe(403);
    await db.query("update meeting_permissions set policy_version='test-v1'");
    await db.query("update account_access set consent_version='superseded'");
    expect((await reserve(text)).statusCode).toBe(403);
    expect((await db.query('select id from usage_reservations')).rowCount).toBe(0);
  });

  it('serializes clients against quota, refuses duplicate dispatch and settles provider token counts once', async () => {
    const operationKeys = [randomUUID(), randomUUID()];
    const [first, second] = await Promise.all([reserve(text, operationKeys[0]), reserve(text, operationKeys[1])]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 403]);
    const winner = first.statusCode === 200 ? 0 : 1;
    const key = operationKeys[winner]!;
    const ticket = (winner === 0 ? first : second).json();
    expect(ticket).toMatchObject({ units: 1, duplicate: false });
    expect((await reserve(text, key)).json()).toMatchObject({ id: ticket.id, duplicate: true });
    expect((await api('check', { scope: scope(), ticket: ticket.id })).statusCode).toBe(200);

    const settle = { userId, id: ticket.id, operationKey: key, used: 1, providerStarted: true, usage: { in: 9, out: 5 } };
    expect((await api('settle', { ...settle, operationKey: randomUUID() }, null)).statusCode).toBe(200);
    expect((await api('check', { scope: scope(), ticket: ticket.id })).statusCode).toBe(200);
    await db.query('update account_sessions set revoked_at=now()');
    expect((await api('check', { scope: scope(), ticket: ticket.id })).statusCode).toBe(403);
    expect((await reserve(text)).statusCode).toBe(403);
    expect((await api('settle', settle, null)).statusCode).toBe(200);
    expect((await api('settle', { ...settle, usage: { in: 99, out: 99 } }, null)).statusCode).toBe(200);
    expect((await db.query('select state,settled_units,provider_input_tokens,provider_output_tokens from usage_reservations')).rows)
      .toEqual([{ state: 'settled', settled_units: 1, provider_input_tokens: '9', provider_output_tokens: '5' }]);
  });

  it('caps speech to grant seconds and charges user time once while keeping both channels in the provider estimate', async () => {
    const key = randomUUID();
    const response = await reserve(speech, key, 10);
    expect(response.statusCode).toBe(200);
    const ticket = response.json();
    expect(ticket).toMatchObject({ units: 3, duplicate: false });
    expect(new Date(ticket.expiresAt).getTime() - now).toBe(3000);
    expect((await reserve(speech, randomUUID(), 10)).statusCode).toBe(403);
    expect((await api('settle', { userId, id: ticket.id, operationKey: key, used: 2, providerStarted: true,
      audio: { me: { started: true, bytes: 64000 }, them: { started: true, bytes: 32000 } } })).statusCode).toBe(200);
    expect((await readEntitlements(db, userId, new Date(now)))?.remaining.live_seconds).toBe(1);
    expect((await db.query('select estimated_micros from provider_budget_days')).rows)
      .toEqual([{ estimated_micros: '6000' }]);
    expect((await reserve(speech, key, 10)).json()).toMatchObject({ id: ticket.id, duplicate: true });
    const lastKey = randomUUID();
    const last = (await reserve(speech, lastKey, 10)).json();
    expect(last.units).toBe(1);
    expect((await api('settle', { userId, id: last.id, operationKey: lastKey, used: 1, providerStarted: true,
      audio: { me: { started: true, bytes: 12800 }, them: { started: false, bytes: 0 } } })).statusCode).toBe(200);
    expect((await db.query('select estimated_micros from provider_budget_days')).rows)
      .toEqual([{ estimated_micros: '7000' }]);
    expect((await db.query('select audio_me_bytes,audio_them_bytes from usage_reservations where id=$1', [last.id])).rows)
      .toEqual([{ audio_me_bytes: 12800, audio_them_bytes: 0 }]);
  });

  it('rejects a settled or expired lease and blocks a summary without its owned closed-meeting job', async () => {
    const wrong = await reserve(text, undefined, undefined, { userId, meetingId, summaryToken: randomUUID() });
    expect(wrong.statusCode).toBe(403);
    const ticket = (await reserve(speech, undefined, 2)).json();
    now += 2100;
    expect((await api('check', { scope: scope(), ticket: ticket.id })).statusCode).toBe(403);
    await db.query("update meetings set state='closed', ended_at=now() where id=$1", [meetingId]);
    const summaryToken = randomUUID();
    await db.query(
      `insert into desktop_meeting_summaries (meeting_id,closed_at,event_count,state,lease_token,lease_until)
       values ($1,now(),1,'pending',$2,now()+interval '30 seconds')`, [meetingId, summaryToken]);
    expect((await reserve(text, undefined, undefined, { userId, meetingId, summaryToken })).statusCode).toBe(200);
  });
});
