import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pino from 'pino';
import { generateKeyPair } from '@ia/shared';
import { HttpCore } from '../../node/src/core/http-core.js';
import { allowEmail, disallowEmail } from '../src/auth/codes.js';
import { createSigner } from '../src/auth/tokens.js';
import { parseCatalog, syncCatalog } from '../src/catalog.js';
import { loadCoreConfig } from '../src/config.js';
import type { Db } from '../src/db.js';
import { createCoreApp } from '../src/http.js';
import { validateStartupCatalog } from '../src/main.js';
import { requestEvidenceReviewV2 } from '../src/evidence-review-jobs.js';
import {
  EMBEDDING_DIMENSIONS,
  buildEmbeddingModelKey,
  type EmbeddingProvider,
} from '../src/embedding-provider.js';
import {
  indexNextDocument,
  indexNextSemanticDocument,
  setSemanticConsent,
  uploadDocument,
} from '../src/documents.js';
import { SECRET, startCoreApp } from './helpers/app.js';
import { testDb } from './helpers/db.js';
import { captureLog } from './helpers/log.js';

const h = { 'x-node-secret': SECRET };
const lines: string[] = [];
let s: Awaited<ReturnType<typeof startCoreApp>>;
beforeAll(async () => { s = await startCoreApp({ log: captureLog(lines) as pino.Logger }); });
afterAll(async () => { await s.stop(); });

describe('internal api', () => {
  it('без секрета и с чужим секретом — 401', async () => {
    expect((await s.app.inject({ method: 'GET', url: '/internal/catalog' })).statusCode).toBe(401);
    expect((await s.app.inject({ method: 'GET', url: '/internal/catalog', headers: { 'x-node-secret': 'no' } })).statusCode).toBe(401);
    expect((await s.app.inject({ method: 'GET', url: '/internal/catalog', headers: h })).statusCode).toBe(200);
  });
  it('ядро выключено — CoreError unavailable', async () => {
    const c = new HttpCore({ url: 'http://127.0.0.1:1', secret: 's' });
    await expect(c.catalog()).rejects.toMatchObject({ code: 'unavailable' });
    await c.close();
  });
  it('неверное тело — 400 invalid', async () => {
    const r = await s.app.inject({ method: 'POST', url: '/internal/events', headers: h, payload: { events: [{ type: 'nope' }] } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe('invalid');
  });
  it('healthz без секрета и не попадает в info-лог', async () => {
    const before = lines.length;
    const r = await s.app.inject({ method: 'GET', url: '/healthz' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true });
    expect(lines.slice(before)).toEqual([]);
  });
  it('коды ошибок и статусы', async () => {
    const r = await s.app.inject({ method: 'POST', url: '/internal/auth/start', headers: h, payload: { email: 'no@x.y' } });
    expect(r.statusCode).toBe(403);
    expect(r.json().error).toBe('not_allowed');
    const r2 = await s.app.inject({ method: 'GET', url: `/internal/meetings/${crypto.randomUUID()}/resume`, headers: h });
    expect(r2.statusCode).toBe(409);
    const r3 = await s.app.inject({ method: 'GET', url: '/internal/users/not-a-uuid/language', headers: h });
    expect(r3.statusCode).toBe(400);
    const r4 = await s.app.inject({ method: 'GET', url: `/internal/users/${crypto.randomUUID()}/language`, headers: h });
    expect(r4.statusCode).toBe(404);
  });
  it('файл: не изображение — 400 invalid; тело не попадает в журнал', async () => {
    const r = await s.app.inject({ method: 'POST', url: `/internal/files?meetingId=${crypto.randomUUID()}`,
      headers: { ...h, 'content-type': 'text/plain' }, payload: 'ТЕЛО-ФАЙЛА' });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe('invalid');
    expect(lines.join('\n')).not.toContain('ТЕЛО-ФАЙЛА');
  });
  it('замеры доходят до latency_samples; плохие значения — 400 invalid', async () => {
    const before = Number((await s.db.query('select count(*) from latency_samples')).rows[0].count);
    const ok = await s.app.inject({ method: 'POST', url: '/internal/latency', headers: h,
      payload: { samples: [{ model: 'fake-fast', firstTokenMs: 250, at: Date.now() }] } });
    expect(ok.statusCode).toBe(200);
    expect(Number((await s.db.query('select count(*) from latency_samples')).rows[0].count)).toBe(before + 1);
    for (const bad of [{ firstTokenMs: 1e12, at: 1 }, { firstTokenMs: -1, at: 1 }, { firstTokenMs: 1, at: 1e300 }]) {
      const r = await s.app.inject({ method: 'POST', url: '/internal/latency', headers: h,
        payload: { samples: [{ model: 'fake-fast', ...bad }] } });
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toBe('invalid');
    }
  });
  it('тексты контекста не попадают в журнал', async () => {
    await s.allow('log@example.com');
    await s.app.inject({ method: 'POST', url: '/internal/auth/start', headers: h, payload: { email: 'log@example.com' } });
    const c = await s.app.inject({ method: 'POST', url: '/internal/auth/confirm', headers: h,
      payload: { email: 'log@example.com', code: '424242' } });
    const id = c.json().user.id;
    await s.app.inject({ method: 'PUT', url: `/internal/users/${id}/context`, headers: h, payload: { text: 'СЕКРЕТНЫЙ-ТЕКСТ' } });
    expect(lines.join('\n')).not.toContain('СЕКРЕТНЫЙ-ТЕКСТ');
  });
});

describe('HttpCore: всё неожиданное — unavailable', () => {
  let stub: Server;
  let url = '';
  let reply: (res: import('node:http').ServerResponse) => void = () => undefined;
  beforeAll(async () => {
    stub = createServer((_req, res) => reply(res));
    await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  });
  afterAll(async () => { await Promise.all(made.map((c) => c.close())); stub.closeAllConnections(); await new Promise((r) => stub.close(r)); });

  const send = (status: number, body: string) => (res: import('node:http').ServerResponse) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body);
  };
  const made: HttpCore[] = [];
  const core = (timeoutMs?: number) => {
    const c = new HttpCore({ url, secret: 's', ...(timeoutMs ? { timeoutMs } : {}) });
    made.push(c);
    return c;
  };

  it('5xx', async () => {
    reply = send(500, '{"error":"internal","message":"x"}');
    await expect(core().catalog()).rejects.toMatchObject({ code: 'unavailable' });
  });
  it('401', async () => {
    reply = send(401, '{"error":"unauthorized","message":"x"}');
    await expect(core().catalog()).rejects.toMatchObject({ code: 'unavailable' });
  });
  it('код ошибки с чужим статусом', async () => {
    reply = send(500, '{"error":"not_allowed","message":"x"}');
    await expect(core().startLogin('a@b.c')).rejects.toMatchObject({ code: 'unavailable' });
  });
  it('описанный код с описанным статусом сохраняется', async () => {
    reply = send(403, '{"error":"not_allowed","message":"x"}');
    await expect(core().startLogin('a@b.c')).rejects.toMatchObject({ code: 'not_allowed', message: 'x' });
  });
  it('любой HTTP 403 становится access_denied, а не unavailable', async () => {
    reply = send(403, '{"error":"forbidden","message":"Нет доступа"}');
    await expect(core().getActiveSession('00000000-0000-4000-8000-000000000001')).rejects.toMatchObject({
      code: 'access_denied', message: 'Нет доступа',
    });
    reply = (res) => { res.writeHead(403, { 'content-type': 'text/plain' }); res.end('forbidden'); };
    await expect(core().getActiveSession('00000000-0000-4000-8000-000000000001')).rejects.toMatchObject({
      code: 'access_denied',
    });
  });
  it('2xx не JSON', async () => {
    reply = (res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>'); };
    await expect(core().catalog()).rejects.toMatchObject({ code: 'unavailable' });
  });
  it('срок вызова', async () => {
    reply = () => undefined;
    await expect(core(100).catalog()).rejects.toMatchObject({ code: 'unavailable' });
  });
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function createUnitVector(axis: number): number[] {
  const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  vec[axis % EMBEDDING_DIMENSIONS] = 1;
  return vec;
}

describe('active-session cache hardening (TTL > 0)', () => {
  async function createCachedEnv(options?: {
    ttlMs?: number;
    interceptQuery?: (sql: string, query: () => Promise<unknown>) => Promise<unknown>;
  }) {
    const { db, drop } = await testDb();
    await syncCatalog(db, parseCatalog(readFileSync(new URL('../../../config/catalog.dev.yaml', import.meta.url), 'utf8')));
    const filesDir = await mkdtemp(join(tmpdir(), 'ia-cache-test-'));
    let clock = Date.UTC(2026, 5, 1, 12, 0, 0);
    const wrappedDb = options?.interceptQuery
      ? new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === 'query') {
            return (text: unknown, params?: unknown) => {
              const sql = typeof text === 'string' ? text : String((text as { text?: string })?.text ?? '');
              const run = () => (target.query as (...args: unknown[]) => Promise<unknown>)(text, ...(params !== undefined ? [params] : []));
              return options.interceptQuery!(sql, run);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as Db
      : db;
    const config = {
      ...loadCoreConfig({}),
      nodeSecret: SECRET,
      devFixedCode: '424242',
      filesDir,
      activeSessionCacheTtlMs: options?.ttlMs ?? 3_000,
    };
    const signer = await createSigner((await generateKeyPair()).privatePem);
    const app = createCoreApp({
      db: wrappedDb,
      signer,
      mailer: { sendCode: async () => undefined },
      config,
      log: pino({ level: 'silent' }),
      now: () => clock,
    });
    const loginUser = async (emailAddr: string) => {
      await allowEmail(db, emailAddr);
      await app.inject({ method: 'POST', url: '/internal/auth/start', headers: h, payload: { email: emailAddr } });
      const res = await app.inject({ method: 'POST', url: '/internal/auth/confirm', headers: h, payload: { email: emailAddr, code: '424242' } });
      expect(res.statusCode).toBe(200);
      return res.json() as { token: string; user: { id: string; email: string } };
    };
    const getContextRev = async (token: string) => {
      const res = await app.inject({ method: 'GET', url: '/desktop/v1/context', headers: { authorization: `Bearer ${token}` } });
      expect(res.statusCode).toBe(200);
      return (res.json() as { context: { revision: string } }).context.revision;
    };
    const startDesktopMeeting = async (userId: string, token: string, replaceExpectedId?: string) => {
      const activeRes = await app.inject({ method: 'GET', url: `/internal/desktop/active?userId=${userId}`, headers: h });
      expect(activeRes.statusCode).toBe(200);
      const active = activeRes.json() as { startCommandLease: string };
      const contextRevision = await getContextRev(token);
      const startRes = await app.inject({
        method: 'POST',
        url: '/internal/desktop/start',
        headers: h,
        payload: {
          userId,
          commandLease: active.startCommandLease,
          opId: crypto.randomUUID(),
          contextRevision,
          runtimeId: crypto.randomUUID(),
          ...(replaceExpectedId ? { replaceExpectedId } : {}),
        },
      });
      expect(startRes.statusCode).toBe(200);
      return startRes.json() as { meeting: { meetingId: string; epoch: number; commandLease: string; contextRevision: string } };
    };
    return {
      app,
      db,
      now: () => clock,
      advance: (ms: number) => { clock += ms; },
      loginUser,
      startDesktopMeeting,
      async stop() {
        await app.close();
        await drop();
        await rm(filesDir, { recursive: true, force: true });
      },
    };
  }

  it('concurrent GET + invalidation during in-flight DB read never repopulates cache with stale state', async () => {
    const enteredRead = deferred();
    const releaseRead = deferred();
    let armBarrier = false;

    const env = await createCachedEnv({
      ttlMs: 3_000,
      interceptQuery: async (sql, run) => {
        if (armBarrier && sql.includes('from meetings') && sql.includes('has_snapshot')) {
          armBarrier = false;
          // Execute the SELECT first so it reads the pre-close active row, then hold it across the end mutation.
          const staleResult = await run();
          enteredRead.resolve();
          await releaseRead.promise;
          return staleResult;
        }
        return run();
      },
    });

    try {
      const { token, user } = await env.loginUser('race@example.com');
      const started = await env.startDesktopMeeting(user.id, token);

      // Arm barrier on the next GET /internal/desktop/active DB read.
      armBarrier = true;
      const inFlightGet = env.app.inject({
        method: 'GET',
        url: `/internal/desktop/active?userId=${user.id}`,
        headers: h,
      });
      await enteredRead.promise;

      // While GET is paused with the stale active row, end the session (commits closed + invalidates cache).
      const endRes = await env.app.inject({
        method: 'POST',
        url: '/internal/desktop/end',
        headers: h,
        payload: {
          userId: user.id,
          meetingId: started.meeting.meetingId,
          expectedEpoch: started.meeting.epoch,
          commandLease: started.meeting.commandLease,
          opId: crypto.randomUUID(),
        },
      });
      expect(endRes.statusCode).toBe(200);

      // Release the paused GET; it returns its own in-flight snapshot, but MUST NOT cache it!
      releaseRead.resolve();
      const firstGet = await inFlightGet;
      expect(firstGet.statusCode).toBe(200);
      expect(firstGet.json().meeting.state).toBe('active');

      // Immediate follow-up GET within TTL (clock unchanged) must observe closed state, not stale cached active.
      const secondGet = await env.app.inject({
        method: 'GET',
        url: `/internal/desktop/active?userId=${user.id}`,
        headers: h,
      });
      expect(secondGet.statusCode).toBe(200);
      expect(secondGet.json().meeting.state).toBe('closed');
    } finally {
      releaseRead.resolve();
      await env.stop();
    }
  });

  it('cache hit authorization check race does not return invalidated snapshot', async () => {
    const enteredAuth = deferred();
    const releaseAuth = deferred();
    let armAuthBarrier = false;

    const env = await createCachedEnv({
      ttlMs: 3_000,
      interceptQuery: async (sql, run) => {
        if (armAuthBarrier && sql.includes('join allowed_emails') && sql.includes('where u.id = $1')) {
          armAuthBarrier = false;
          const result = await run();
          enteredAuth.resolve();
          await releaseAuth.promise;
          return result;
        }
        return run();
      },
    });

    try {
      const { token, user } = await env.loginUser('auth-race@example.com');
      const started = await env.startDesktopMeeting(user.id, token);

      // Prime cache with active meeting.
      const warm = await env.app.inject({ method: 'GET', url: `/internal/desktop/active?userId=${user.id}`, headers: h });
      expect(warm.statusCode).toBe(200);
      expect(warm.json().meeting.state).toBe('active');

      // Pause the next cache-hit request during its owner allowlist check.
      armAuthBarrier = true;
      const inFlightHit = env.app.inject({ method: 'GET', url: `/internal/desktop/active?userId=${user.id}`, headers: h });
      await enteredAuth.promise;

      // End the meeting while cache-hit auth check is paused.
      const endRes = await env.app.inject({
        method: 'POST',
        url: '/internal/desktop/end',
        headers: h,
        payload: {
          userId: user.id,
          meetingId: started.meeting.meetingId,
          expectedEpoch: started.meeting.epoch,
          commandLease: started.meeting.commandLease,
          opId: crypto.randomUUID(),
        },
      });
      expect(endRes.statusCode).toBe(200);

      releaseAuth.resolve();
      const afterRace = await inFlightHit;
      expect(afterRace.statusCode).toBe(200);
      // Must fall through to fresh DB state instead of returning the invalidated cached entry.
      expect(afterRace.json().meeting.state).toBe('closed');
    } finally {
      releaseAuth.resolve();
      await env.stop();
    }
  });

  it('invalidates cleanly across active -> resumed -> replaced -> closed transitions and respects TTL expiration', async () => {
    let meetingsSelectCount = 0;
    const env = await createCachedEnv({
      ttlMs: 3_000,
      interceptQuery: async (sql, run) => {
        if (sql.includes('from meetings') && sql.includes('has_snapshot')) {
          meetingsSelectCount += 1;
        }
        return run();
      },
    });

    try {
      const { token, user } = await env.loginUser('transitions@example.com');
      const first = await env.startDesktopMeeting(user.id, token);

      meetingsSelectCount = 0;
      const g1 = await env.app.inject({ method: 'GET', url: `/internal/desktop/active?userId=${user.id}`, headers: h });
      expect(g1.statusCode).toBe(200);
      expect(g1.json().meeting).toMatchObject({ meetingId: first.meeting.meetingId, state: 'active', epoch: 1 });
      expect(meetingsSelectCount).toBe(1);

      // Within TTL: served from cache without re-querying meetings table.
      env.advance(1_000);
      const g2 = await env.app.inject({ method: 'GET', url: `/internal/desktop/active?userId=${user.id}`, headers: h });
      expect(g2.statusCode).toBe(200);
      expect(g2.json().meeting.meetingId).toBe(first.meeting.meetingId);
      expect(g2.json().startCommandLease).toBe(g1.json().startCommandLease);
      expect(meetingsSelectCount).toBe(1);

      // Past TTL: cache expires and re-queries DB.
      env.advance(2_500);
      const g3 = await env.app.inject({ method: 'GET', url: `/internal/desktop/active?userId=${user.id}`, headers: h });
      expect(g3.statusCode).toBe(200);
      expect(meetingsSelectCount).toBe(2);

      // Transition 1: active -> resumed (epoch 1 -> 2).
      const resumeRes = await env.app.inject({
        method: 'POST',
        url: '/internal/desktop/resume',
        headers: h,
        payload: {
          userId: user.id,
          meetingId: first.meeting.meetingId,
          expectedEpoch: first.meeting.epoch,
          commandLease: g3.json().meeting.commandLease,
          opId: crypto.randomUUID(),
          runtimeId: crypto.randomUUID(),
          contextRevision: first.meeting.contextRevision,
        },
      });
      expect(resumeRes.statusCode).toBe(200);
      const afterResume = await env.app.inject({ method: 'GET', url: `/internal/desktop/active?userId=${user.id}`, headers: h });
      expect(afterResume.statusCode).toBe(200);
      expect(afterResume.json().meeting).toMatchObject({ meetingId: first.meeting.meetingId, state: 'active', epoch: 2 });

      // Transition 2: active -> replaced with a new meeting.
      const replaced = await env.startDesktopMeeting(user.id, token, first.meeting.meetingId);
      expect(replaced.meeting.meetingId).not.toBe(first.meeting.meetingId);
      const afterReplace = await env.app.inject({ method: 'GET', url: `/internal/desktop/active?userId=${user.id}`, headers: h });
      expect(afterReplace.statusCode).toBe(200);
      expect(afterReplace.json().meeting).toMatchObject({ meetingId: replaced.meeting.meetingId, state: 'active', epoch: 1 });

      // Transition 3: active -> closed.
      const endRes = await env.app.inject({
        method: 'POST',
        url: '/internal/desktop/end',
        headers: h,
        payload: {
          userId: user.id,
          meetingId: replaced.meeting.meetingId,
          expectedEpoch: replaced.meeting.epoch,
          commandLease: afterReplace.json().meeting.commandLease,
          opId: crypto.randomUUID(),
        },
      });
      expect(endRes.statusCode).toBe(200);
      const afterClose = await env.app.inject({ method: 'GET', url: `/internal/desktop/active?userId=${user.id}`, headers: h });
      expect(afterClose.statusCode).toBe(200);
      expect(afterClose.json().meeting).toMatchObject({ meetingId: replaced.meeting.meetingId, state: 'closed' });
    } finally {
      await env.stop();
    }
  });

  it('owner revocation (disallowEmail) and token loss/logout immediately deny or invalidate cached sessions', async () => {
    let meetingsSelectCount = 0;
    const env = await createCachedEnv({
      ttlMs: 3_000,
      interceptQuery: async (sql, run) => {
        if (sql.includes('from meetings') && sql.includes('has_snapshot')) {
          meetingsSelectCount += 1;
        }
        return run();
      },
    });

    try {
      const { token, user } = await env.loginUser('revoke@example.com');
      const started = await env.startDesktopMeeting(user.id, token);

      // Warm cache.
      meetingsSelectCount = 0;
      const warm = await env.app.inject({ method: 'GET', url: `/internal/desktop/active?userId=${user.id}`, headers: h });
      expect(warm.statusCode).toBe(200);
      expect(warm.json().meeting.meetingId).toBe(started.meeting.meetingId);
      expect(meetingsSelectCount).toBe(1);

      // Revoke allowlist directly in DB (simulating admin CLI disallowEmail) WITHOUT advancing clock.
      await disallowEmail(env.db, user.email);
      const revokedRes = await env.app.inject({ method: 'GET', url: `/internal/desktop/active?userId=${user.id}`, headers: h });
      expect(revokedRes.statusCode).toBe(403);
      expect(revokedRes.json().error).toBe('access_denied');

      // Re-allow user: cached entry must have been purged so DB is queried fresh.
      await allowEmail(env.db, user.email);
      const afterReallow = await env.app.inject({ method: 'GET', url: `/internal/desktop/active?userId=${user.id}`, headers: h });
      expect(afterReallow.statusCode).toBe(200);
      expect(meetingsSelectCount).toBe(2);

      // Token loss (401 on desktop API) invalidates cache immediately.
      const badToken = await env.app.inject({
        method: 'GET',
        url: '/desktop/v1/context',
        headers: { authorization: 'Bearer invalid.token.here' },
      });
      expect(badToken.statusCode).toBe(401);
      const afterTokenLoss = await env.app.inject({ method: 'GET', url: `/internal/desktop/active?userId=${user.id}`, headers: h });
      expect(afterTokenLoss.statusCode).toBe(200);
      expect(meetingsSelectCount).toBe(3);

      // Cabinet logout invalidates cache immediately.
      const logoutRes = await env.app.inject({
        method: 'POST',
        url: '/cabinet/api/auth/logout',
        headers: { 'x-cabinet-request': '1' },
      });
      expect(logoutRes.statusCode).toBe(200);
      const afterLogout = await env.app.inject({ method: 'GET', url: `/internal/desktop/active?userId=${user.id}`, headers: h });
      expect(afterLogout.statusCode).toBe(200);
      expect(meetingsSelectCount).toBe(4);
    } finally {
      await env.stop();
    }
  });
});

describe('review-worker v2 routes, heartbeat, and healthz readiness', () => {
  const REVIEW_SECRET = 'review-worker-secret-distinct';
  const rh = { 'x-review-worker-secret': REVIEW_SECRET };
  const reviewLogs: string[] = [];
  let appEnv: Awaited<ReturnType<typeof startCoreApp>>;

  beforeAll(async () => {
    appEnv = await startCoreApp({
      reviewWorkerSecret: REVIEW_SECRET,
      log: captureLog(reviewLogs) as pino.Logger,
    });
  });

  afterAll(async () => {
    await appEnv.stop();
  });

  it('rejects missing/wrong secrets and malformed payloads on v2 and heartbeat routes', async () => {
    for (const url of [
      '/internal/review-worker/heartbeat',
      '/internal/review-worker/v2/claim',
      '/internal/review-worker/v2/finish-chunk',
      '/internal/review-worker/v2/finish-synthesis',
    ]) {
      const noSecret = await appEnv.app.inject({ method: 'POST', url, payload: {} });
      expect(noSecret.statusCode).toBe(401);
      expect(noSecret.headers['cache-control']).toBe('no-store');

      const nodeSecretReused = await appEnv.app.inject({
        method: 'POST',
        url,
        headers: { 'x-review-worker-secret': SECRET },
        payload: {},
      });
      expect(nodeSecretReused.statusCode).toBe(401);
    }

    const badHeartbeat = await appEnv.app.inject({
      method: 'POST',
      url: '/internal/review-worker/heartbeat',
      headers: rh,
      payload: { workerId: 'w1', protocolVersion: 3, modelStatus: 'verified' },
    });
    expect(badHeartbeat.statusCode).toBe(400);
    expect(badHeartbeat.json()).toEqual({ error: 'invalid', message: 'Неверный запрос' });

    const extraClaimField = await appEnv.app.inject({
      method: 'POST',
      url: '/internal/review-worker/v2/claim',
      headers: rh,
      payload: { extra: true },
    });
    expect(extraClaimField.statusCode).toBe(400);
    expect(extraClaimField.json().error).toBe('invalid');

    const badChunk = await appEnv.app.inject({
      method: 'POST',
      url: '/internal/review-worker/v2/finish-chunk',
      headers: rh,
      payload: { meetingId: 'not-a-uuid', outcome: 'failed' },
    });
    expect(badChunk.statusCode).toBe(400);
    expect(badChunk.json().error).toBe('invalid');

    const badSynth = await appEnv.app.inject({
      method: 'POST',
      url: '/internal/review-worker/v2/finish-synthesis',
      headers: rh,
      payload: { meetingId: crypto.randomUUID(), outcome: 'unknown' },
    });
    expect(badSynth.statusCode).toBe(400);
    expect(badSynth.json().error).toBe('invalid');
  });

  it('reports reviewWorker readiness in /healthz across offline, v1-only, and v2-verified heartbeats without leaking secrets', async () => {
    const beforeLogs = reviewLogs.length;
    const h0 = await appEnv.app.inject({ method: 'GET', url: '/healthz' });
    expect(h0.statusCode).toBe(200);
    expect(h0.json()).toMatchObject({
      ok: true,
      reviewWorker: {
        online: false,
        compatible: false,
        workerOnline: false,
        compatibleWorkerOnline: false,
        modelReady: false,
        modelStatus: 'unavailable',
        protocolVersion: null,
        lastPollAt: null,
        lastError: null,
      },
    });
    expect(reviewLogs.slice(beforeLogs)).toEqual([]);

    // v1 worker heartbeat: online=true, compatible=false.
    const hb1 = await appEnv.app.inject({
      method: 'POST',
      url: '/internal/review-worker/heartbeat',
      headers: rh,
      payload: { workerId: 'legacy-w1', protocolVersion: 1, modelStatus: 'verified' },
    });
    expect(hb1.statusCode).toBe(200);
    expect(hb1.json()).toEqual({ ok: true });

    const h1 = await appEnv.app.inject({ method: 'GET', url: '/healthz' });
    expect(h1.statusCode).toBe(200);
    expect(h1.json().reviewWorker).toMatchObject({
      online: true,
      compatible: false,
      workerOnline: true,
      compatibleWorkerOnline: false,
      modelReady: false,
      protocolVersion: 1,
    });

    // v2 verified worker heartbeat: online=true, compatible=true, modelReady=true.
    const hb2 = await appEnv.app.inject({
      method: 'POST',
      url: '/internal/review-worker/heartbeat',
      headers: rh,
      payload: { workerId: 'v2-worker-1', protocolVersion: 2, modelStatus: 'verified' },
    });
    expect(hb2.statusCode).toBe(200);

    const h2 = await appEnv.app.inject({ method: 'GET', url: '/healthz' });
    expect(h2.statusCode).toBe(200);
    const bodyText = h2.body;
    expect(bodyText).not.toContain(REVIEW_SECRET);
    expect(bodyText).not.toContain(SECRET);
    expect(h2.json().reviewWorker).toMatchObject({
      online: true,
      compatible: true,
      workerOnline: true,
      compatibleWorkerOnline: true,
      modelReady: true,
      modelStatus: 'verified',
      protocolVersion: 2,
      lastError: null,
    });
  });

  it('executes v2 claim -> finish-chunk -> finish-synthesis over HTTP while preventing v1 /claim from stealing v2 jobs', async () => {
    await appEnv.allow('v2review@example.com');
    await appEnv.app.inject({ method: 'POST', url: '/internal/auth/start', headers: h, payload: { email: 'v2review@example.com' } });
    const auth = await appEnv.app.inject({
      method: 'POST',
      url: '/internal/auth/confirm',
      headers: h,
      payload: { email: 'v2review@example.com', code: '424242' },
    });
    const userId = auth.json().user.id as string;
    const meetingId = crypto.randomUUID();
    const closedAt = new Date(Date.now() - 30_000);
    const ev1Id = crypto.randomUUID();

    await appEnv.db.query(
      `insert into meetings (id, user_id, title, started_at, ended_at, state, close_reason, last_event_at, evidence_revision)
       values ($1, $2, 'Review V2 HTTP', $3, $4, 'closed', 'user', $4, 1)`,
      [meetingId, userId, new Date(closedAt.getTime() - 10_000), closedAt],
    );
    await appEnv.db.query(
      `insert into meeting_events (id, meeting_id, at, type, payload)
       values ($1, $2, $3, 'utterance', $4::jsonb)`,
      [ev1Id, meetingId, new Date(closedAt.getTime() - 5_000), JSON.stringify({ lane: 'them', text: 'Расскажите про индексы PostgreSQL' })],
    );

    // Ensure v2 worker heartbeat is active, then request v2 review.
    await appEnv.app.inject({
      method: 'POST',
      url: '/internal/review-worker/heartbeat',
      headers: rh,
      payload: { workerId: 'v2-http-worker', protocolVersion: 2, modelStatus: 'verified' },
    });
    const reqStatus = await requestEvidenceReviewV2(appEnv.db, { userId, meetingId }, true, { bypassRateLimit: true });
    expect(reqStatus.state).toBe('pending');

    // Legacy v1 /claim MUST NOT claim a v2 job.
    const v1Claim = await appEnv.app.inject({
      method: 'POST',
      url: '/internal/review-worker/claim',
      headers: rh,
      payload: {},
    });
    expect(v1Claim.statusCode).toBe(200);
    expect(v1Claim.json()).toEqual({ job: null });

    // v2 /v2/claim claims chunk 0.
    const chunkClaim = await appEnv.app.inject({
      method: 'POST',
      url: '/internal/review-worker/v2/claim',
      headers: rh,
      payload: {},
    });
    expect(chunkClaim.statusCode).toBe(200);
    const chunkJob = chunkClaim.json().job;
    expect(chunkJob).toMatchObject({ reviewVersion: 2, stage: 'chunk', meetingId, ordinal: 0 });

    const validOutput = {
      items: [{
        kind: 'topic',
        text: 'Обсуждались индексы PostgreSQL',
        evidence: [{ eventId: ev1Id, quote: 'Расскажите про индексы PostgreSQL' }],
      }],
      questionCoverage: [{
        question: 'Индексы PostgreSQL',
        status: 'unanswered_in_recording',
        summary: 'Вопрос задан, ответ кандидата не зафиксирован',
        evidence: [{ eventId: ev1Id, quote: 'Расскажите про индексы PostgreSQL' }],
      }],
      observedGaps: [],
      practiceTopics: [],
    };

    const chunkFinish = await appEnv.app.inject({
      method: 'POST',
      url: '/internal/review-worker/v2/finish-chunk',
      headers: rh,
      payload: {
        meetingId,
        closureId: chunkJob.closureId,
        inputRevision: chunkJob.inputRevision,
        ordinal: chunkJob.ordinal,
        token: chunkJob.token,
        outcome: 'completed',
        output: validOutput,
      },
    });
    expect(chunkFinish.statusCode).toBe(200);
    expect(chunkFinish.json()).toEqual({ accepted: true });

    // v2 /v2/claim now claims synthesis stage.
    const synthClaim = await appEnv.app.inject({
      method: 'POST',
      url: '/internal/review-worker/v2/claim',
      headers: rh,
      payload: {},
    });
    expect(synthClaim.statusCode).toBe(200);
    const synthJob = synthClaim.json().job;
    expect(synthJob).toMatchObject({ reviewVersion: 2, stage: 'synthesis', meetingId });

    const synthFinish = await appEnv.app.inject({
      method: 'POST',
      url: '/internal/review-worker/v2/finish-synthesis',
      headers: rh,
      payload: {
        meetingId,
        closureId: synthJob.closureId,
        inputRevision: synthJob.inputRevision,
        token: synthJob.token,
        outcome: 'completed',
        output: validOutput,
      },
    });
    expect(synthFinish.statusCode).toBe(200);
    expect(synthFinish.json()).toEqual({ accepted: true });
  });
});

describe('config, startup catalog guard, and desktop semantic search wiring', () => {
  it('loads typed RAG embedding config, strictProductionCatalog, and bounded reviewWorkerHeartbeatTtlMs', () => {
    const devCfg = loadCoreConfig({ NODE_ENV: 'development' });
    expect(devCfg.ragEmbeddingEnabled).toBe(false);
    expect(devCfg.ragEmbeddingModel).toBe('text-embedding-3-small');
    expect(devCfg.ragEmbeddingBaseUrl).toBe('https://api.getapi.ru/v1/embeddings');
    expect(devCfg.strictProductionCatalog).toBe(false);
    expect(devCfg.reviewWorkerHeartbeatTtlMs).toBeGreaterThanOrEqual(1_000);
    expect(devCfg.reviewWorkerHeartbeatTtlMs).toBeLessThanOrEqual(60_000);

    const prodCfg = loadCoreConfig({
      NODE_ENV: 'production',
      STRICT_PRODUCTION_CATALOG: 'false',
      EXPECTED_SPEECH_PROVIDER: 'nexara',
      RAG_EMBEDDING_ENABLED: 'true',
      RAG_EMBEDDING_URL: 'http://127.0.0.1:8088/v1/embeddings',
      RAG_EMBEDDING_MAX_CONCURRENCY: '4',
      RAG_EMBEDDING_DAILY_TOKEN_CAP: '500000',
      RAG_EMBEDDING_DAILY_REQUEST_CAP: '2000',
      RAG_EMBEDDING_QUERY_TIMEOUT_MS: '400',
      REVIEW_WORKER_HEARTBEAT_TTL_MS: '999999',
    });
    expect(prodCfg.strictProductionCatalog).toBe(true);
    expect(prodCfg.expectedSpeechProvider).toBe('nexara');
    expect(prodCfg.ragEmbeddingEnabled).toBe(true);
    expect(prodCfg.ragEmbeddingBaseUrl).toBe('http://127.0.0.1:8088/v1/embeddings');
    expect(prodCfg.embedding.route).toBe('loopback');
    expect(prodCfg.ragEmbeddingMaxConcurrency).toBe(4);
    expect(prodCfg.ragEmbeddingDailyTokenCap).toBe(500_000);
    expect(prodCfg.ragEmbeddingDailyRequestCap).toBe(2_000);
    expect(prodCfg.ragEmbeddingQueryTimeoutMs).toBe(400);
    expect(prodCfg.reviewWorkerHeartbeatTtlMs).toBe(60_000);
  });

  it('validateStartupCatalog fails closed in production for missing/non-Nexara defaults and passes on catalog.nexara.yaml', async () => {
    const { db, drop } = await testDb();
    try {
      const prodConfig = loadCoreConfig({ NODE_ENV: 'production' });
      const devConfig = loadCoreConfig({ NODE_ENV: 'development' });

      // Empty app_defaults: warns in dev, throws in prod.
      const warns: string[] = [];
      await expect(validateStartupCatalog(db, devConfig, { warn: (m: unknown) => { warns.push(String(m)); } })).resolves.toBeUndefined();
      expect(warns.length).toBeGreaterThan(0);
      await expect(validateStartupCatalog(db, prodConfig)).rejects.toThrow(/app_defaults is empty/i);

      // Dev/fake catalog: rejected in prod.
      await syncCatalog(db, parseCatalog(readFileSync(new URL('../../../config/catalog.dev.yaml', import.meta.url), 'utf8')));
      await expect(validateStartupCatalog(db, prodConfig)).rejects.toThrow(/Production startup refused/i);

      // Beta Deepgram catalog: rejected in prod when Nexara is default target, allowed only if explicitly expected.
      await syncCatalog(db, parseCatalog(readFileSync(new URL('../../../config/catalog.beta-getapi.yaml', import.meta.url), 'utf8')));
      await expect(validateStartupCatalog(db, prodConfig)).rejects.toThrow(/does not match required "nexara"/i);
      await expect(validateStartupCatalog(db, { ...prodConfig, expectedSpeechProvider: 'deepgram' })).resolves.toBeUndefined();

      // Nexara 80ms catalog: passes in production!
      await syncCatalog(db, parseCatalog(readFileSync(new URL('../../../config/catalog.nexara.yaml', import.meta.url), 'utf8')));
      await expect(validateStartupCatalog(db, prodConfig)).resolves.toBeUndefined();

      // Disabling vision default in DB causes production startup to fail closed.
      await db.query(`update catalog_models set enabled = false where key = (select model_key from app_defaults where name = 'vision')`);
      await expect(validateStartupCatalog(db, prodConfig)).rejects.toThrow(/default "vision".*disabled/i);
    } finally {
      await drop();
    }
  });

  it('wires embeddingProvider into /internal/desktop/document-search for semantic retrieval', async () => {
    const { db, drop } = await testDb();
    const filesDir = await mkdtemp(join(tmpdir(), 'ia-rag-http-'));
    const modelKey = buildEmbeddingModelKey('loopback');
    let embedCalls = 0;
    const fakeProvider: EmbeddingProvider = {
      enabled: true,
      modelKey,
      dimensions: EMBEDDING_DIMENSIONS,
      maxBatchSize: 16,
      budgetLimits: {
        maxRequestsPerDay: 1_000,
        maxTokensPerDay: 1_000_000,
        maxCostMicrosPerDay: 1_000_000,
        costMicrosPerMillionTokens: 20_000,
      },
      async embed(inputs) {
        embedCalls += 1;
        return {
          modelKey,
          vectors: inputs.map(() => createUnitVector(3)),
        };
      },
      close() {},
    };

    try {
      await syncCatalog(db, parseCatalog(readFileSync(new URL('../../../config/catalog.dev.yaml', import.meta.url), 'utf8')));
      const config = { ...loadCoreConfig({}), nodeSecret: SECRET, devFixedCode: '424242', filesDir };
      const signer = await createSigner((await generateKeyPair()).privatePem);
      const app = createCoreApp({
        db,
        signer,
        mailer: { sendCode: async () => undefined },
        config,
        log: pino({ level: 'silent' }),
        embeddingProvider: fakeProvider,
      });

      try {
        await allowEmail(db, 'rag@example.com');
        await app.inject({ method: 'POST', url: '/internal/auth/start', headers: h, payload: { email: 'rag@example.com' } });
        const auth = await app.inject({
          method: 'POST',
          url: '/internal/auth/confirm',
          headers: h,
          payload: { email: 'rag@example.com', code: '424242' },
        });
        const { token, user } = auth.json() as { token: string; user: { id: string } };

        await setSemanticConsent(db, user.id, true, { modelKey });
        await uploadDocument(db, user.id, {
          name: 'architecture.txt',
          format: 'txt',
          bytes: Buffer.from('Идемпотентность платежей обеспечивается уникальным ключом операции в базе данных.', 'utf8'),
        });
        const ac = new AbortController();
        expect(await indexNextDocument(db, ac.signal, { semanticModelKey: modelKey })).toBe(true);
        expect(await indexNextSemanticDocument(db, fakeProvider, ac.signal)).toBe(true);

        const active = (await app.inject({ method: 'GET', url: `/internal/desktop/active?userId=${user.id}`, headers: h })).json();
        const ctx = (await app.inject({ method: 'GET', url: '/desktop/v1/context', headers: { authorization: `Bearer ${token}` } })).json();
        const started = (await app.inject({
          method: 'POST',
          url: '/internal/desktop/start',
          headers: h,
          payload: {
            userId: user.id,
            commandLease: active.startCommandLease,
            opId: crypto.randomUUID(),
            contextRevision: ctx.context.revision,
            runtimeId: crypto.randomUUID(),
          },
        })).json();

        const beforeSearchCalls = embedCalls;
        // Paraphrase query with zero lexical overlap against stored text -> retrieved via semantic path!
        const searchRes = await app.inject({
          method: 'POST',
          url: '/internal/desktop/document-search',
          headers: h,
          payload: {
            userId: user.id,
            meetingId: started.meeting.meetingId,
            query: 'deduplication retry safety',
          },
        });
        expect(searchRes.statusCode).toBe(200);
        const body = searchRes.json() as { fragments: Array<{ documentName: string; text: string }>; mode: string };
        expect(embedCalls).toBeGreaterThan(beforeSearchCalls);
        expect(body.mode).toBe('semantic');
        expect(body.fragments).toHaveLength(1);
        expect(body.fragments[0]!.documentName).toBe('architecture.txt');
      } finally {
        await app.close();
      }
    } finally {
      await drop();
      await rm(filesDir, { recursive: true, force: true });
    }
  });
});
