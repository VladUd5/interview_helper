import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { requestCode } from '../src/auth/codes.js';
import { startCoreApp } from './helpers/app.js';

describe('desktop browser PKCE handoff', () => {
  let s: Awaited<ReturnType<typeof startCoreApp>>;
  let cookieHeader = '';

  beforeAll(async () => {
    s = await startCoreApp({ code: '123456' });
    await s.allow('browser-user@example.test');
    await requestCode(s.db, 'browser-user@example.test', new Date(), '123456');
    const confirm = await s.app.inject({
      method: 'POST',
      url: '/cabinet/api/auth/confirm',
      headers: { 'x-cabinet-request': '1' },
      payload: { email: 'browser-user@example.test', code: '123456' },
    });
    expect(confirm.statusCode).toBe(200);
    cookieHeader = String(confirm.headers['set-cookie']).split(';')[0]!;
  });

  afterAll(async () => {
    await s?.stop();
  });

  it('completes PKCE start -> pending -> approve -> one-time token exchange', async () => {
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier, 'utf8').digest('base64url');

    const started = await s.app.inject({
      method: 'POST',
      url: '/desktop/v1/auth/browser/start',
      payload: { codeChallenge },
    });
    expect(started.statusCode).toBe(200);
    const { handoffId, expiresInSec } = started.json() as { handoffId: string; expiresInSec: number };
    expect(handoffId).toMatch(/^[0-9a-f-]{36}$/);
    expect(expiresInSec).toBe(300);

    // Pending before approval
    const pending = await s.app.inject({
      method: 'POST',
      url: '/desktop/v1/auth/browser/poll',
      payload: { handoffId, codeVerifier },
    });
    expect(pending.statusCode).toBe(200);
    expect(pending.json()).toEqual({ status: 'pending' });

    // Wrong verifier is rejected
    const wrong = await s.app.inject({
      method: 'POST',
      url: '/desktop/v1/auth/browser/poll',
      payload: { handoffId, codeVerifier: randomBytes(32).toString('base64url') },
    });
    expect(wrong.statusCode).toBe(404);

    // Approve requires CSRF header
    const noCsrf = await s.app.inject({
      method: 'POST',
      url: '/cabinet/api/desktop-login/approve',
      headers: { cookie: cookieHeader },
      payload: { handoffId },
    });
    expect(noCsrf.statusCode).toBe(403);

    // Approve with valid cabinet session cookie
    const approved = await s.app.inject({
      method: 'POST',
      url: '/cabinet/api/desktop-login/approve',
      headers: { cookie: cookieHeader, 'x-cabinet-request': '1' },
      payload: { handoffId },
    });
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toEqual({ ok: true });

    // Poll exchanges once for a valid desktop Bearer token
    const exchanged = await s.app.inject({
      method: 'POST',
      url: '/desktop/v1/auth/browser/poll',
      payload: { handoffId, codeVerifier },
    });
    expect(exchanged.statusCode).toBe(200);
    const body = exchanged.json() as { status: string; token: string; user: { email: string } };
    expect(body.status).toBe('approved');
    expect(body.token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(body.user.email).toBe('browser-user@example.test');

    // Token works against desktop API
    const models = await s.app.inject({
      method: 'GET',
      url: '/desktop/v1/models',
      headers: { authorization: `Bearer ${body.token}` },
    });
    expect(models.statusCode).toBe(200);

    // Replay is rejected (410 expired/consumed)
    const replay = await s.app.inject({
      method: 'POST',
      url: '/desktop/v1/auth/browser/poll',
      payload: { handoffId, codeVerifier },
    });
    expect(replay.statusCode).toBe(410);
  });
});
