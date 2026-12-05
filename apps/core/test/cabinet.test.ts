import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateKeyPair, newId, verifyToken, type UserDto } from '@ia/shared';
import { createCoreApp } from '../src/http.js';
import { createSigner } from '../src/auth/tokens.js';
import { createMailer } from '../src/auth/mailer.js';
import { allowEmail, disallowEmail } from '../src/auth/codes.js';
import { loadCoreConfig } from '../src/config.js';
import { testDb } from './helpers/db.js';
import { testSmtp } from './helpers/smtp.js';
import { captureLog } from './helpers/log.js';

const prefix = '/cabinet/api';
const csrf = { 'x-cabinet-request': '1' };
const a = 'alice@example.test', b = 'bob@example.test';

describe('К1: кабинет с PostgreSQL и настоящим локальным SMTP', () => {
  let database: Awaited<ReturnType<typeof testDb>>;
  let smtp: Awaited<ReturnType<typeof testSmtp>>;
  let signer: Awaited<ReturnType<typeof createSigner>>;
  let app: ReturnType<typeof createCoreApp>;
  let config: ReturnType<typeof loadCoreConfig>;
  let lines: string[];
  beforeEach(async () => {
    database = await testDb();
    smtp = await testSmtp();
    signer = await createSigner((await generateKeyPair()).privatePem);
    lines = [];
    const log = captureLog(lines);
    config = { ...loadCoreConfig({ NODE_ENV: 'production' }), smtpUrl: smtp.url, nodeSecret: 'local-test-secret' };
    app = createCoreApp({ db: database.db, signer, config, log,
      mailer: createMailer({ smtpUrl: smtp.url, from: 'login@example.test', production: true, log }) });
    await allowEmail(database.db, a);
    await allowEmail(database.db, b);
  });
  afterEach(async () => {
    await app?.close();
    await smtp?.stop();
    await database?.drop();
  });
  const post = (path: string, payload?: object, headers: Record<string, string> = csrf) =>
    app.inject({ method: 'POST', url: `${prefix}${path}`, headers, ...(payload ? { payload } : {}) });
  const profile = (cookie?: string) => app.inject({ method: 'GET', url: `${prefix}/me`, headers: cookie ? { cookie } : {} });
  async function start(email: string) {
    expect((await post('/auth/start', { email })).statusCode).toBe(200);
    const message = smtp.messages.findLast((m) => m.recipient === email.trim().toLowerCase())!;
    expect(message.code).toMatch(/^\d{6}$/);
    return message.code;
  }
  async function login(email: string) {
    const code = await start(email);
    const response = await post('/auth/confirm', { email, code });
    expect(response.statusCode).toBe(200);
    expect(response.json()).not.toHaveProperty('token');
    const setCookie = String(response.headers['set-cookie']);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain(`Path=${prefix};`);
    expect(setCookie).not.toContain('Domain=');
    return { cookie: setCookie.split(';')[0]!, user: response.json().user as UserDto, code };
  }

  it('две независимые HTTP-сессии; профиль из БД, выход очищает только свою cookie', async () => {
    // Use actual loopback HTTP, including browser-equivalent separate cookie jars.
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    const sessions: { cookie: string; email: string }[] = [];
    for (const email of [a, b]) {
      const request = (path: string, body: object) => fetch(`${url}${prefix}${path}`, {
        method: 'POST', headers: { ...csrf, 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      expect((await request('/auth/start', { email })).status).toBe(200);
      const code = smtp.messages.findLast((m) => m.recipient === email)!.code;
      expect(code).toMatch(/^\d{6}$/);
      const response = await request('/auth/confirm', { email, code });
      expect(response.status).toBe(200);
      expect(await response.json()).not.toHaveProperty('token');
      sessions.push({ email, cookie: response.headers.get('set-cookie')!.split(';')[0]! });
    }
    expect(sessions[0]!.cookie).not.toBe(sessions[1]!.cookie);
    for (const session of sessions) {
      const response = await fetch(`${url}${prefix}/me`, { headers: { cookie: session.cookie } });
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toMatchObject({ user: { email: session.email, role: 'user' } });
    }
    await database.db.query("update users set role = 'admin' where email = $1", [a]);
    expect((await profile(sessions[0]!.cookie)).json().user.role).toBe('admin');
    const out = await fetch(`${url}${prefix}/auth/logout`, { method: 'POST', headers: { ...csrf, cookie: sessions[0]!.cookie } });
    const cleared = out.headers.get('set-cookie')!;
    expect(cleared).toContain('Max-Age=0');
    expect(cleared).toContain(`Path=${prefix}; HttpOnly; SameSite=Lax;`);
    expect(cleared).toContain('Secure');
    expect((await profile(cleared.split(';')[0])).statusCode).toBe(401);
    expect((await profile()).statusCode).toBe(401);
    expect((await profile(sessions[1]!.cookie)).statusCode).toBe(200);
    // Logout is explicitly not server-side token revocation.
    expect((await profile(sessions[0]!.cookie)).statusCode).toBe(200);
    expect((await database.db.query('select count(*)::int n from meetings')).rows[0].n).toBe(0);
  });

  it('неверный, просроченный и использованный коды не создают сессию', async () => {
    const code = await start(a);
    const bad = code === '000000' ? '111111' : '000000';
    const reject = async (email: string, candidate: string) => {
      const r = await post('/auth/confirm', { email, code: candidate });
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toBe('invalid_code');
      expect(r.headers['set-cookie']).toBeUndefined();
    };
    await reject(a, bad);
    await database.db.query("update login_codes set expires_at = now() - interval '1 second' where email = $1", [a]);
    await reject(a, code);
    expect((await database.db.query('select count(*)::int n from users')).rows[0].n).toBe(0);
    const session = await login(b);
    await reject(b, session.code);
  });

  it('без cookie, с подменой, истёкшим/чужим токеном и дубликатами — 401', async () => {
    const session = await login(a);
    const expired = await signer.sign(session.user, Math.floor(Date.now() / 1000) - 31 * 86400);
    const otherSigner = await createSigner((await generateKeyPair()).privatePem);
    const absent = await signer.sign({ ...session.user, id: newId() });
    const invalidId = await signer.sign({ ...session.user, id: 'invalid' });
    for (const cookie of [undefined, 'cabinet_session=bad', `${session.cookie}x`,
      `cabinet_session=${expired}`, `cabinet_session=${await otherSigner.sign(session.user)}`,
      `cabinet_session=${absent}`, `cabinet_session=${invalidId}`, `${session.cookie}; ${session.cookie}`]) {
      const r = await profile(cookie);
      expect(r.statusCode).toBe(401);
      expect(r.headers['cache-control']).toBe('no-store');
    }
    await disallowEmail(database.db, a);
    expect((await profile(session.cookie)).statusCode).toBe(401);
  });

  it('allowlist, частота отправки и лимит попыток остаются общими со старым входом', async () => {
    expect((await post('/auth/start', { email: 'nobody@example.test' })).statusCode).toBe(403);
    const code = await start(a);
    const oldHeaders = { 'x-node-secret': config.nodeSecret };
    expect((await app.inject({ method: 'POST', url: '/internal/auth/start', headers: oldHeaders, payload: { email: a } })).statusCode).toBe(409);
    for (let i = 0; i < 5; i++) {
      expect((await post('/auth/confirm', { email: a, code: code === '000000' ? '111111' : '000000' })).statusCode).toBe(400);
    }
    const oldConfirm = await app.inject({ method: 'POST', url: '/internal/auth/confirm', headers: oldHeaders, payload: { email: a, code } });
    expect(oldConfirm.statusCode).toBe(400);
    expect(smtp.messages).toHaveLength(1);
  });

  it('старый вход выпускает прежний токен, кабинет не открывает internal без секрета', async () => {
    const code = await start(a);
    const old = await app.inject({ method: 'POST', url: '/internal/auth/confirm', headers: { 'x-node-secret': config.nodeSecret }, payload: { email: a, code } });
    expect(old.statusCode).toBe(200);
    expect(old.headers['set-cookie']).toBeUndefined();
    expect(await verifyToken(signer.jwks(), old.json().token)).toMatchObject({ email: a });
    expect((await post('/auth/confirm', { email: a, code })).statusCode).toBe(400);
    const session = await login(b);
    expect((await app.inject({ url: '/internal/catalog', headers: { cookie: session.cookie } })).statusCode).toBe(401);
    expect((await app.inject({ url: `${prefix}/meetings`, headers: { cookie: session.cookie } })).statusCode).toBe(200);
  });

  it('CSRF, валидация и SMTP fallback: отказ до побочных эффектов', async () => {
    for (const path of ['/auth/start', '/auth/confirm', '/auth/logout']) {
      expect((await post(path, { email: a, code: '123456' }, {})).statusCode).toBe(403);
      expect((await post(path, {}, { ...csrf, 'sec-fetch-site': 'cross-site' })).statusCode).toBe(403);
    }
    const preflight = await app.inject({ method: 'OPTIONS', url: `${prefix}/auth/confirm`, headers: { origin: 'https://evil.example', 'access-control-request-headers': 'x-cabinet-request' } });
    expect(preflight.headers['access-control-allow-origin']).toBeUndefined();
    expect((await post('/auth/start', { email: a, userId: newId() })).statusCode).toBe(400);
    expect((await post('/auth/start', { email: 'bad\r\naddress' })).statusCode).toBe(400);
    config.smtpUrl = '';
    expect((await post('/auth/start', { email: a })).statusCode).toBe(503);
    expect(smtp.messages).toHaveLength(0);
    expect((await database.db.query('select count(*)::int n from login_codes')).rows[0].n).toBe(0);
  });

  it('почта нормализуется, чувствительные данные не попадают в журналы', async () => {
    const session = await login(' ALICE@EXAMPLE.TEST ');
    await app.inject({ url: `${prefix}/me?code=secret-query-marker`, headers: { cookie: session.cookie } });
    const logs = lines.join('\n');
    for (const secret of [a, session.code, session.cookie.split('=')[1]!, 'secret-query-marker']) expect(logs).not.toContain(secret);
    config.nodeEnv = 'development';
    const out = await post('/auth/logout');
    expect(out.headers['set-cookie']).not.toContain('Secure');
    expect(out.headers['set-cookie']).toContain('HttpOnly');
  });
});
