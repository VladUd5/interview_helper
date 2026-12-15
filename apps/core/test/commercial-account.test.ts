import { createHash } from 'node:crypto';
import pino from 'pino';
import { generateKeyPair } from '@ia/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { blockAccount } from '../src/account-access.js';
import { loadCoreConfig } from '../src/config.js';
import { createCoreApp } from '../src/http.js';
import { createSigner } from '../src/auth/tokens.js';
import { FIXED_CODE, SECRET, startCoreApp } from './helpers/app.js';
import { commercialTestEnv } from './helpers/commercial.js';
import { testDb } from './helpers/db.js';

it('revokes an issued desktop bearer instead of only discarding it locally', async () => {
  const core = await startCoreApp();
  try {
    const email = 'logout@example.test';
    await core.allow(email);
    const node = { 'x-node-secret': SECRET };
    await core.app.inject({ method: 'POST', url: '/internal/auth/start', headers: node, payload: { email } });
    const confirmed = await core.app.inject({
      method: 'POST', url: '/internal/auth/confirm', headers: node, payload: { email, code: FIXED_CODE },
    });
    expect(confirmed.statusCode).toBe(200);
    const headers = { authorization: `Bearer ${confirmed.json().token}` };
    expect((await core.app.inject({ url: '/desktop/v1/history', headers })).statusCode).toBe(200);
    expect((await core.app.inject({ method: 'POST', url: '/desktop/v1/account/logout', headers })).statusCode).toBe(200);
    expect((await core.app.inject({ url: '/desktop/v1/history', headers })).statusCode).toBe(401);
  } finally {
    await core.stop();
  }
});

const node = { 'x-node-secret': SECRET };
const csrf = { 'x-cabinet-request': '1' };
const primaryEmail = 'new@example.test';
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe('commercial account lifecycle', () => {
  const resources: Array<{ close(): Promise<void> }> = [];
  afterEach(async () => {
    await Promise.all(resources.splice(0).map(resource => resource.close()));
  });

  async function fixture(overrides?: NodeJS.ProcessEnv) {
    const { db, drop } = await testDb();
    const config = loadCoreConfig(commercialTestEnv({
      NODE_SECRET: SECRET, SMTP_URL: 'smtp://unused.example.test:25', DEV_FIXED_CODE: FIXED_CODE, ...overrides,
    }));
    const signer = await createSigner((await generateKeyPair()).privatePem);
    const outbox: Array<{ email: string; code: string }> = [];
    let now = Math.floor(Date.now() / 3_600_000) * 3_600_000 + 300_000;
    const app = createCoreApp({
      db, config, signer, now: () => now, log: pino({ level: 'silent' }),
      mailer: { sendCode: async (email, code) => { outbox.push({ email, code }); } },
    });
    resources.push({ close: async () => { await app.close(); await drop(); } });
    const start = (email = primaryEmail, clientIp = '203.0.113.1') =>
      app.inject({ method: 'POST', url: '/cabinet/api/auth/start',
        headers: { ...csrf, 'x-forwarded-for': clientIp }, payload: { email } });
    const confirm = (code: string, email = primaryEmail, clientIp = '203.0.113.1') =>
      app.inject({ method: 'POST', url: '/cabinet/api/auth/confirm',
        headers: { ...csrf, 'x-forwarded-for': clientIp }, payload: { email, code } });
    const signIn = async (email = primaryEmail) => {
      const started = await start(email);
      expect(started.statusCode).toBe(200);
      const result = await confirm(outbox.at(-1)!.code, email);
      expect(result.statusCode).toBe(200);
      return { user: result.json().user, cookie: result.cookies[0]!, token: result.cookies[0]!.value };
    };
    return { config, db, app, signer, outbox, start, confirm, signIn, tick: (ms: number) => { now += ms; } };
  }

  it('creates a user, context, trial and revocable session only once after a valid OTP', async () => {
    const f = await fixture();
    expect((await f.start(' New@EXAMPLE.TEST ')).json()).toEqual({ ok: true });
    expect(await f.db.query('select id from users')).toMatchObject({ rowCount: 0 });
    expect(f.outbox).toEqual([{ email: primaryEmail, code: expect.stringMatching(/^\d{6}$/) }]);
    const code = f.outbox[0]!.code;
    const stored = (await f.db.query('select code_hash from login_codes')).rows[0]!;
    expect(stored.code_hash).not.toEqual(createHash('sha256').update(code).digest('hex'));
    expect((await f.confirm(code === '000000' ? '111111' : '000000')).statusCode).toBe(400);
    const results = await Promise.all(Array.from({ length: 4 }, () => f.confirm(code)));
    expect(results.map(r => r.statusCode).sort()).toEqual([200, 400, 400, 400]);
    expect((await f.db.query('select id from users')).rowCount).toBe(1);
    expect((await f.db.query('select user_id from contexts')).rowCount).toBe(1);
    expect((await f.db.query("select user_id from access_grants where kind = 'trial'")).rowCount).toBe(1);
    expect((await f.db.query('select id from account_sessions')).rowCount).toBe(1);
    expect((await f.db.query('select email from allowed_emails')).rowCount).toBe(0);
    expect((await f.db.query('select email from login_codes')).rowCount).toBe(0);
    const second = await f.signIn();
    expect(second.user.id).toBe(results.find(r => r.statusCode === 200)!.json().user.id);
    expect((await f.db.query("select user_id from access_grants where kind = 'trial'")).rowCount).toBe(1);
  });

  it('allows desktop OTP only for a registered account and cannot consume a web signup code', async () => {
    const f = await fixture();
    const clientIp = '203.0.113.9';
    const send = () => f.app.inject({ method: 'POST', url: '/internal/auth/start', headers: node,
      payload: { email: primaryEmail, clientIp } });
    const desktopConfirm = (code: string) => f.app.inject({ method: 'POST', url: '/internal/auth/confirm', headers: node,
      payload: { email: primaryEmail, clientIp, code } });
    expect((await send()).json()).toEqual({ ok: true });
    expect(f.outbox).toHaveLength(0);
    await f.start();
    const signupCode = f.outbox[0]!.code;
    expect((await desktopConfirm(signupCode)).statusCode).toBe(400);
    expect((await f.db.query('select id from users')).rowCount).toBe(0);
    expect((await f.confirm(signupCode)).statusCode).toBe(200);
    expect((await send()).json()).toEqual({ ok: true });
    expect(f.outbox).toHaveLength(2);
    const signedIn = await desktopConfirm(f.outbox.at(-1)!.code);
    expect(signedIn.statusCode).toBe(200);
    expect(signedIn.json()).toMatchObject({ user: { email: primaryEmail }, token: expect.any(String) });
    const borrowedCookie = { ...csrf, cookie: `cabinet_session=${signedIn.json().token}` };
    expect((await f.app.inject({
      method: 'PUT', url: '/cabinet/api/account/password', headers: borrowedCookie,
      payload: { password: 'a long test-only password' },
    })).statusCode).toBe(403);
  });

  it('sets and resets desktop passwords with fresh web OTP and revokes earlier device tokens', async () => {
    const f = await fixture();
    const { cookie } = await f.signIn();
    const headers = { ...csrf, cookie: `${cookie.name}=${cookie.value}` };
    const password = 'a long test-only password';
    const replacement = 'a different test-only password';
    const change = (password: string) => f.app.inject({
      method: 'PUT', url: '/cabinet/api/account/password', headers, payload: { password },
    });
    const login = (password: string, email = primaryEmail) => f.app.inject({
      method: 'POST', url: '/desktop/v1/auth/password', payload: { email, password },
    });
    expect((await change('too short')).statusCode).toBe(400);
    expect((await change(password)).statusCode).toBe(200);
    const invalid = await login('wrong');
    const absent = await login('wrong', 'unknown@example.test');
    expect(invalid.statusCode).toBe(401);
    expect(absent.statusCode).toBe(401);
    expect(invalid.json()).toEqual(absent.json());
    const authenticated = await login(password);
    expect(authenticated.statusCode).toBe(200);
    const oldToken = authenticated.json().token;
    expect((await change(replacement)).statusCode).toBe(200);
    expect((await login(password)).statusCode).toBe(401);
    expect((await login(replacement)).statusCode).toBe(200);
    expect((await f.app.inject({ url: '/desktop/v1/history', headers: bearer(oldToken) })).statusCode).toBe(401);
    f.tick(10 * 60_000);
    expect((await change(password)).statusCode).toBe(403);
  });

  it('uses distributed per-email and canonical IP counters without leaking delivery state', async () => {
    const f = await fixture({ OTP_START_EMAIL_PER_HOUR: '1', OTP_START_IP_PER_HOUR: '2' });
    expect((await f.start(primaryEmail, '203.0.113.1')).json()).toEqual({ ok: true });
    f.tick(61_000);
    expect((await f.start(primaryEmail.toUpperCase(), '203.0.113.2')).json()).toEqual({ ok: true });
    expect((await f.start('second@example.test', '::ffff:203.0.113.1')).json()).toEqual({ ok: true });
    expect((await f.start('third@example.test', '203.0.113.1')).json()).toEqual({ ok: true });
    expect(f.outbox.map(message => message.email)).toEqual([primaryEmail, 'second@example.test']);
    const buckets = await f.db.query('select encode(bucket_key, \'hex\') as key, request_count from auth_rate_buckets');
    expect(buckets.rows).toHaveLength(4);
    for (const row of buckets.rows) expect(row.key).toMatch(/^[a-f0-9]{64}$/);
    expect(buckets.rows.map(row => row.request_count).sort()).toEqual([1, 1, 1, 2]);
  });

  it('does not send without configured SMTP or for blocked existing accounts', async () => {
    const withoutSmtp = await fixture({ SMTP_URL: '' });
    expect((await withoutSmtp.start()).statusCode).toBe(503);
    expect(withoutSmtp.outbox).toHaveLength(0);
    const f = await fixture();
    const { token, user } = await f.signIn();
    await f.start();
    const beforeBlock = f.outbox.at(-1)!.code;
    await blockAccount(f.db, primaryEmail, true, new Date());
    expect((await f.start()).json()).toEqual({ ok: true });
    expect(f.outbox).toHaveLength(2);
    expect((await f.confirm(beforeBlock)).statusCode).toBe(400);
    expect((await f.app.inject({ url: '/desktop/v1/history', headers: bearer(token) })).statusCode).toBe(401);
    expect((await f.db.query('select state from account_access where user_id = $1', [user.id])).rows[0]!.state).toBe('blocked');
  });

  it('requires the current consent for Node use and rejects untracked, mismatched and revoked bearers', async () => {
    const f = await fixture();
    const { user, token } = await f.signIn();
    const desktop = bearer(token);
    const verify = (auth: Record<string, string>, body: { userId: string; requireConsent?: boolean }) =>
      f.app.inject({ method: 'POST', url: '/internal/auth/verify', headers: { ...node, ...auth }, payload: body });
    expect((await verify({}, { userId: user.id })).statusCode).toBe(401);
    const oldToken = await f.signer.sign(user);
    expect((await verify(bearer(oldToken), { userId: user.id })).statusCode).toBe(401);
    expect((await verify(desktop, { userId: crypto.randomUUID() })).statusCode).toBe(401);
    expect((await verify(desktop, { userId: user.id, requireConsent: true })).statusCode).toBe(403);
    expect((await f.app.inject({ url: '/desktop/v1/account/access', headers: desktop })).json())
      .toMatchObject({ mode: 'commercial', consentRequired: true, policyVersion: 'test-v1' });
    const accept = (payload: Record<string, unknown>) => f.app.inject({
      method: 'POST', url: '/desktop/v1/account/consent', headers: desktop, payload,
    });
    const consent = await f.app.inject({
      method: 'POST', url: '/desktop/v1/account/consent', headers: desktop, payload: { version: 'test-v1' },
    });
    expect(consent.json()).toMatchObject({ consentRequired: false, consentVersion: 'test-v1' });
    expect((await verify(desktop, { userId: user.id, requireConsent: true })).statusCode).toBe(200);
    expect((await accept({ version: 'test-v1', role: 'admin' })).statusCode).toBe(400);
    expect((await f.app.inject({ method: 'POST', url: '/desktop/v1/account/logout', headers: desktop })).statusCode).toBe(200);
    expect((await verify(desktop, { userId: user.id, requireConsent: true })).statusCode).toBe(401);
  });

  it('revokes all devices only after fresh cabinet OTP confirmation', async () => {
    const f = await fixture();
    const { token } = await f.signIn();
    const signInCabinet = async () => {
      expect((await f.app.inject({ method: 'POST', url: '/cabinet/api/auth/start', headers: csrf, payload: { email: primaryEmail } })).statusCode).toBe(200);
      const confirmed = await f.app.inject({
        method: 'POST', url: '/cabinet/api/auth/confirm', headers: csrf,
        payload: { email: primaryEmail, code: f.outbox.at(-1)!.code },
      });
      expect(confirmed.statusCode).toBe(200);
      return confirmed.cookies[0]!;
    };
    const stale = await signInCabinet();
    const revoke = (cookie: typeof stale, extra?: Record<string, string>) => f.app.inject({
      method: 'POST', url: '/cabinet/api/account/revoke-sessions',
      headers: { ...csrf, cookie: `${cookie.name}=${cookie.value}`, ...extra },
    });
    f.tick(10 * 60_000);
    expect((await revoke(stale)).statusCode).toBe(403);
    const fresh = await signInCabinet();
    expect((await revoke(fresh, { 'sec-fetch-site': 'cross-site' })).statusCode).toBe(403);
    expect((await revoke(fresh)).statusCode).toBe(200);
    expect((await f.app.inject({ url: '/desktop/v1/history', headers: bearer(token) })).statusCode).toBe(401);
  });
});
