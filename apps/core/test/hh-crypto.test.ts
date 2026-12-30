import { randomBytes, randomUUID } from 'node:crypto';
import { generateKeyPair } from '@ia/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { exportAccountData, requestAccountDeletion } from '../src/account-data.js';
import { createMailer } from '../src/auth/mailer.js';
import { createSigner } from '../src/auth/tokens.js';
import { loadCoreConfig } from '../src/config.js';
import type { Db } from '../src/db.js';
import {
  decryptHhStorageState,
  encryptHhStorageState,
  parseHhEncryptionKey,
  validateHhStorageState,
} from '../src/hh/crypto.js';
import { createCoreApp } from '../src/http.js';
import { insertUser, testDb } from './helpers/db.js';
import { captureLog } from './helpers/log.js';
import { testSmtp } from './helpers/smtp.js';

const SAMPLE_STORAGE_STATE = {
  cookies: [
    {
      name: 'hhtoken',
      value: 'SUPER_SECRET_HH_TOKEN_VALUE_12345',
      domain: '.hh.ru',
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'Lax' as const,
    },
    {
      name: 'hhuid',
      value: 'applicant-uid-987',
      domain: 'hh.ru',
      path: '/',
    },
  ],
  origins: [
    {
      origin: 'https://hh.ru',
      localStorage: [{ name: 'ui_theme', value: 'dark' }],
    },
  ],
};

describe('HH storageState AES-256-GCM crypto & validation', () => {
  it('parses 32-byte hex and base64 keys and rejects invalid key lengths', () => {
    expect(parseHhEncryptionKey(undefined)).toBeNull();
    expect(parseHhEncryptionKey('   ')).toBeNull();

    const rawKey = randomBytes(32);
    const fromHex = parseHhEncryptionKey(rawKey.toString('hex'));
    expect(fromHex?.equals(rawKey)).toBe(true);

    const fromB64 = parseHhEncryptionKey(rawKey.toString('base64'));
    expect(fromB64?.equals(rawKey)).toBe(true);

    const fromB64Url = parseHhEncryptionKey(rawKey.toString('base64url'));
    expect(fromB64Url?.equals(rawKey)).toBe(true);

    expect(() => parseHhEncryptionKey('deadbeef')).toThrow(/32 bytes/);
    expect(() => parseHhEncryptionKey('z'.repeat(64))).toThrow(/32 bytes/);
  });

  it('encrypts with random 12-byte IV + 16-byte authTag and binds AAD = userId:sessionId', () => {
    const key = randomBytes(32);
    const wrongKey = randomBytes(32);
    const userId = randomUUID();
    const sessionId = randomUUID();

    const validated = validateHhStorageState(SAMPLE_STORAGE_STATE);
    expect(validated.domain).toBe('hh.ru');
    expect(validated.cookieCount).toBe(2);

    const enc1 = encryptHhStorageState(validated.state, key, { userId, sessionId });
    const enc2 = encryptHhStorageState(validated.state, key, { userId, sessionId });

    expect(enc1.iv).toHaveLength(12);
    expect(enc1.authTag).toHaveLength(16);
    expect(enc1.iv.equals(enc2.iv)).toBe(false);
    expect(enc1.ciphertext.toString('utf8')).not.toContain('SUPER_SECRET_HH_TOKEN_VALUE_12345');

    const decrypted = decryptHhStorageState(enc1, key, { userId, sessionId });
    expect(decrypted).toEqual(validated.state);

    // Wrong AAD userId fails authentication
    expect(() => decryptHhStorageState(enc1, key, { userId: randomUUID(), sessionId })).toThrow(
      /authenticate or decrypt/,
    );
    // Wrong AAD sessionId fails authentication
    expect(() => decryptHhStorageState(enc1, key, { userId, sessionId: randomUUID() })).toThrow(
      /authenticate or decrypt/,
    );
    // Wrong key fails authentication
    expect(() => decryptHhStorageState(enc1, wrongKey, { userId, sessionId })).toThrow(
      /authenticate or decrypt/,
    );

    // Tampered ciphertext fails GCM tag verification
    const tamperedCiphertext = Buffer.from(enc1.ciphertext);
    tamperedCiphertext[0] = (tamperedCiphertext[0] ?? 0) ^ 0xff;
    expect(() =>
      decryptHhStorageState(
        { ciphertext: tamperedCiphertext, iv: enc1.iv, authTag: enc1.authTag },
        key,
        { userId, sessionId },
      ),
    ).toThrow(/authenticate or decrypt/);

    // Tampered authTag fails GCM tag verification
    const tamperedTag = Buffer.from(enc1.authTag);
    tamperedTag[0] = (tamperedTag[0] ?? 0) ^ 0xff;
    expect(() =>
      decryptHhStorageState(
        { ciphertext: enc1.ciphertext, iv: enc1.iv, authTag: tamperedTag },
        key,
        { userId, sessionId },
      ),
    ).toThrow(/authenticate or decrypt/);
  });

  it('rejects non-hh domains, malformed storageState, and never leaks cookie values in error messages', () => {
    expect(() => validateHhStorageState('{broken-json-SECRET_COOKIE_999')).toThrow(/формат JSON/);
    try {
      validateHhStorageState({
        cookies: [{ name: 'sid', value: 'LEAK_TEST_SECRET_777', domain: 'evil.example', path: '/' }],
      });
      expect.unreachable('should reject foreign domain');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).toContain('hh.ru');
      expect(msg).not.toContain('LEAK_TEST_SECRET_777');
    }

    expect(() => validateHhStorageState({ cookies: [] })).toThrow(/структура storageState/);
    expect(() =>
      validateHhStorageState(
        { cookies: [{ name: 'sid', value: 'local-val', domain: '127.0.0.1', path: '/' }] },
        { allowLoopback: false },
      ),
    ).toThrow(/hh\.ru/);
    expect(
      validateHhStorageState(
        { cookies: [{ name: 'sid', value: 'local-val', domain: '127.0.0.1', path: '/' }] },
        { allowLoopback: true },
      ).domain,
    ).toBe('127.0.0.1');
  });

  it('accepts Chromium Playwright 1.52 storageState metadata (partitionKey, _crHasCrossSiteAncestor, indexedDB) and strips third-party cookies/origins', () => {
    const validated = validateHhStorageState({
      cookies: [
        {
          name: 'hhtoken',
          value: 'hh-first-party-token',
          domain: '.hh.ru',
          path: '/',
          httpOnly: true,
          secure: true,
          sameSite: 'Lax',
          partitionKey: 'https://hh.ru',
          _crHasCrossSiteAncestor: false,
        },
        {
          name: '_ym_uid',
          value: 'third-party-analytics-cookie',
          domain: '.yandex.ru',
          path: '/',
          partitionKey: { topLevelSite: 'https://hh.ru', hasCrossSiteAncestor: true },
          _crHasCrossSiteAncestor: true,
        },
      ],
      origins: [
        {
          origin: 'https://hh.ru',
          localStorage: [{ name: 'hh_pref', value: '1', extraField: 'ignored' }],
          indexedDB: [],
        },
        {
          origin: 'https://mc.yandex.ru',
          localStorage: [{ name: 'tracker', value: 'secret' }],
          indexedDB: [],
        },
      ],
      extraRootMeta: 'ignored',
    });

    expect(validated.domain).toBe('hh.ru');
    expect(validated.cookieCount).toBe(1);
    expect(validated.state.cookies).toHaveLength(1);
    expect(validated.state.cookies[0]).toEqual({
      name: 'hhtoken',
      value: 'hh-first-party-token',
      domain: '.hh.ru',
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
    });
    expect(validated.state.origins).toEqual([
      {
        origin: 'https://hh.ru',
        localStorage: [{ name: 'hh_pref', value: '1' }],
      },
    ]);
  });
});

describe('HH cabinet & internal worker API privacy, limits, and account lifecycle', () => {
  let fixture: Awaited<ReturnType<typeof testDb>>;
  let db: Db;

  beforeEach(async () => {
    fixture = await testDb();
    db = fixture.db;
  });

  afterEach(async () => {
    await fixture?.drop();
  });

  it('never exposes decrypted storageState to cabinet or export, enforces worker auth & daily limits, and erases on account deletion', async () => {
    const smtp = await testSmtp();
    const logLines: string[] = [];
    const log = captureLog(logLines);
    const encKeyHex = randomBytes(32).toString('hex');
    const workerSecret = 'hh-worker-secret-test-999';
    const config = loadCoreConfig({
      NODE_ENV: 'test',
      DEV_FIXED_CODE: '123456',
      SMTP_URL: smtp.url,
      NODE_SECRET: 'node-secret-abc',
      HH_SESSION_ENCRYPTION_KEY: encKeyHex,
      HH_WORKER_SECRET: workerSecret,
    });
    const signer = await createSigner((await generateKeyPair()).privatePem);
    const app = createCoreApp({
      db,
      config,
      log,
      signer,
      mailer: createMailer({ smtpUrl: smtp.url, from: 'noreply@example.test', production: false, log }),
    });

    try {
      const email = 'hh-owner@example.com';
      await db.query('insert into allowed_emails(email) values($1)', [email]);
      await app.inject({
        method: 'POST',
        url: '/cabinet/api/auth/start',
        headers: { 'x-cabinet-request': '1' },
        payload: { email },
      });
      const loginRes = await app.inject({
        method: 'POST',
        url: '/cabinet/api/auth/confirm',
        headers: { 'x-cabinet-request': '1' },
        payload: { email, code: '123456' },
      });
      expect(loginRes.statusCode).toBe(200);
      const rawCookie = String(loginRes.headers['set-cookie']);
      const cookie = rawCookie.split(';')[0]!;
      const userId = (loginRes.json() as { user: { id: string } }).user.id;

      // Upload storageState
      const putSession = await app.inject({
        method: 'PUT',
        url: '/cabinet/api/hh/session',
        headers: { cookie, 'x-cabinet-request': '1' },
        payload: { storageState: SAMPLE_STORAGE_STATE },
      });
      expect(putSession.statusCode).toBe(200);
      expect(JSON.stringify(putSession.json())).not.toContain('SUPER_SECRET_HH_TOKEN_VALUE_12345');

      // Verify encrypted in Postgres
      const { rows: [rawRow] } = await db.query<{ storage_state_enc: Buffer }>(
        'select storage_state_enc from hh_sessions where user_id = $1',
        [userId],
      );
      expect(rawRow!.storage_state_enc.toString('utf8')).not.toContain('SUPER_SECRET_HH_TOKEN_VALUE_12345');

      // Save settings with dailyApplyLimit = 1
      const putSettings = await app.inject({
        method: 'PUT',
        url: '/cabinet/api/hh/settings',
        headers: { cookie, 'x-cabinet-request': '1' },
        payload: {
          autopilotEnabled: true,
          targetRole: 'Backend TypeScript Engineer',
          searchQuery: 'TypeScript Node.js',
          desiredSalary: 350000,
          profileText: 'PRIVATE_PROFILE_BIO_TEXT',
          excludedTerms: ['SpamCo'],
          dailyApplyLimit: 1,
          dailyChatReplyLimit: 2,
          dailyResumeLimit: 1,
        },
      });
      expect(putSettings.statusCode).toBe(200);

      // Cabinet GET /hh/state never leaks cookies
      const stateRes = await app.inject({
        method: 'GET',
        url: '/cabinet/api/hh/state',
        headers: { cookie },
      });
      expect(stateRes.statusCode).toBe(200);
      expect(stateRes.body).not.toContain('SUPER_SECRET_HH_TOKEN_VALUE_12345');
      expect(stateRes.json().session).toMatchObject({ domain: 'hh.ru', cookieCount: 2, status: 'active' });

      // Enqueue job
      const runRes = await app.inject({
        method: 'POST',
        url: '/cabinet/api/hh/run',
        headers: { cookie, 'x-cabinet-request': '1' },
        payload: { jobType: 'vacancy_apply' },
      });
      expect(runRes.statusCode).toBe(200);

      // Internal worker endpoint rejects wrong secret
      const unauthClaim = await app.inject({
        method: 'POST',
        url: '/internal/hh-worker/claim',
        headers: { 'x-hh-worker-secret': 'wrong-secret' },
        payload: { workerId: 'w-1' },
      });
      expect(unauthClaim.statusCode).toBe(401);

      // Authorized worker claims decrypted storageState
      const claimRes = await app.inject({
        method: 'POST',
        url: '/internal/hh-worker/claim',
        headers: { 'x-hh-worker-secret': workerSecret },
        payload: { workerId: 'w-1' },
      });
      expect(claimRes.statusCode).toBe(200);
      const claimed = claimRes.json().job;
      expect(claimed.storageState.cookies[0].value).toBe('SUPER_SECRET_HH_TOKEN_VALUE_12345');

      // Record 1st apply -> succeeds; 2nd apply -> budgetExhausted (dailyApplyLimit = 1)
      const rec1 = await app.inject({
        method: 'POST',
        url: '/internal/hh-worker/record-action',
        headers: { 'x-hh-worker-secret': workerSecret },
        payload: {
          jobId: claimed.id,
          leaseToken: claimed.leaseToken,
          actionKind: 'vacancy_apply',
          status: 'completed',
          vacancyId: '9001',
          targetTitle: 'TS Engineer',
          companyName: 'TechCorp',
          targetUrl: 'https://hh.ru/vacancy/9001',
          summary: 'PRIVATE_COVER_LETTER_SNIPPET',
        },
      });
      expect(rec1.json()).toMatchObject({ accepted: true, budgetExhausted: false });

      const rec2 = await app.inject({
        method: 'POST',
        url: '/internal/hh-worker/record-action',
        headers: { 'x-hh-worker-secret': workerSecret },
        payload: {
          jobId: claimed.id,
          leaseToken: claimed.leaseToken,
          actionKind: 'vacancy_apply',
          status: 'completed',
          vacancyId: '9002',
          targetTitle: 'TS Engineer 2',
          companyName: 'TechCorp 2',
          targetUrl: 'https://hh.ru/vacancy/9002',
        },
      });
      expect(rec2.json()).toMatchObject({ accepted: false, budgetExhausted: true });

      // Worker hits CAPTCHA -> pause-user-action transitions both job and session to needs_user_action
      const pauseRes = await app.inject({
        method: 'POST',
        url: '/internal/hh-worker/pause-user-action',
        headers: { 'x-hh-worker-secret': workerSecret },
        payload: {
          jobId: claimed.id,
          leaseToken: claimed.leaseToken,
          reason: 'captcha_required',
          message: 'На hh.ru требуется ручное прохождение CAPTCHA',
          targetUrl: 'https://hh.ru/captcha',
        },
      });
      expect(pauseRes.json()).toEqual({ accepted: true });

      const pausedState = (await app.inject({
        method: 'GET',
        url: '/cabinet/api/hh/state',
        headers: { cookie },
      })).json();
      expect(pausedState.session).toMatchObject({ status: 'needs_user_action', pauseReason: 'captcha_required' });
      expect(pausedState.activeJob).toMatchObject({ status: 'needs_user_action', pauseReason: 'captcha_required' });

      // Uploading a fresh storageState immediately cancels stale needs_user_action job in the same transaction
      const refreshSessionRes = await app.inject({
        method: 'PUT',
        url: '/cabinet/api/hh/session',
        headers: { cookie, 'x-cabinet-request': '1' },
        payload: { storageState: SAMPLE_STORAGE_STATE },
      });
      expect(refreshSessionRes.statusCode).toBe(200);
      const stateAfterReupload = (await app.inject({
        method: 'GET',
        url: '/cabinet/api/hh/state',
        headers: { cookie },
      })).json();
      expect(stateAfterReupload.session.status).toBe('active');
      expect(stateAfterReupload.activeJob.status).toBe('cancelled');

      // User raises dailyApplyLimit and triggers concurrent POST /run -> exactly one 200 and one 409 conflict (never 500)
      await app.inject({
        method: 'PUT',
        url: '/cabinet/api/hh/settings',
        headers: { cookie, 'x-cabinet-request': '1' },
        payload: {
          autopilotEnabled: true,
          targetRole: 'Backend TypeScript Engineer',
          searchQuery: 'TypeScript Node.js',
          desiredSalary: 350000,
          profileText: 'PRIVATE_PROFILE_BIO_TEXT',
          excludedTerms: ['SpamCo'],
          dailyApplyLimit: 5,
          dailyChatReplyLimit: 2,
          dailyResumeLimit: 1,
        },
      });
      const [concurrentRunA, concurrentRunB] = await Promise.all([
        app.inject({
          method: 'POST',
          url: '/cabinet/api/hh/run',
          headers: { cookie, 'x-cabinet-request': '1' },
          payload: { jobType: 'vacancy_apply' },
        }),
        app.inject({
          method: 'POST',
          url: '/cabinet/api/hh/run',
          headers: { cookie, 'x-cabinet-request': '1' },
          payload: { jobType: 'vacancy_apply' },
        }),
      ]);
      expect([concurrentRunA.statusCode, concurrentRunB.statusCode].sort()).toEqual([200, 409]);

      // Claim resumed job and test global Stop button fences active lease
      const claimRes2 = await app.inject({
        method: 'POST',
        url: '/internal/hh-worker/claim',
        headers: { 'x-hh-worker-secret': workerSecret },
        payload: { workerId: 'w-1' },
      });
      const claimed2 = claimRes2.json().job;
      expect(claimed2).toBeTruthy();

      const stopRes = await app.inject({
        method: 'POST',
        url: '/cabinet/api/hh/stop',
        headers: { cookie, 'x-cabinet-request': '1' },
      });
      expect(stopRes.statusCode).toBe(200);

      const hbAfterStop = await app.inject({
        method: 'POST',
        url: '/internal/hh-worker/heartbeat',
        headers: { 'x-hh-worker-secret': workerSecret },
        payload: { jobId: claimed2.id, leaseToken: claimed2.leaseToken, workerId: 'w-1' },
      });
      expect(hbAfterStop.json()).toEqual({ accepted: false, shouldStop: true });

      // Account export must NOT contain cookie secret, and server info logs must NOT leak cookie/profile/letter
      const { rows: [sessRow] } = await db.query<{ id: string }>(
        'select id from account_sessions where user_id = $1 limit 1',
        [userId],
      );
      const exported = await exportAccountData(db, {
        user: { id: userId, email, role: 'user', createdAt: new Date().toISOString() },
        sessionId: sessRow!.id,
      });
      expect(exported.body).not.toContain('SUPER_SECRET_HH_TOKEN_VALUE_12345');
      expect(JSON.parse(exported.body).data.hhSessions).toHaveLength(1);
      expect(JSON.parse(exported.body).data.hhActionsLog).toHaveLength(2);

      const allLogs = logLines.join('\n');
      expect(allLogs).not.toContain('SUPER_SECRET_HH_TOKEN_VALUE_12345');
      expect(allLogs).not.toContain('PRIVATE_PROFILE_BIO_TEXT');
      expect(allLogs).not.toContain('PRIVATE_COVER_LETTER_SNIPPET');

      // Account deletion wipes all 5 HH tables and fences in-flight worker lease
      await requestAccountDeletion(
        db,
        {
          user: { id: userId, email, role: 'user', createdAt: new Date().toISOString() },
          sessionId: sessRow!.id,
        },
        { confirmation: 'DELETE', version: 1 },
      );

      for (const table of ['hh_sessions', 'hh_autopilot_settings', 'hh_jobs', 'hh_actions_log', 'hh_daily_counters']) {
        const countRes = await db.query(`select 1 from ${table} where user_id = $1`, [userId]);
        expect(countRes.rowCount).toBe(0);
      }

      const completeAfterErase = await app.inject({
        method: 'POST',
        url: '/internal/hh-worker/complete',
        headers: { 'x-hh-worker-secret': workerSecret },
        payload: { jobId: claimed.id, leaseToken: claimed.leaseToken },
      });
      expect(completeAfterErase.json()).toEqual({ accepted: false });
    } finally {
      await app.close();
      await smtp.stop();
      void insertUser;
    }
  });
});
