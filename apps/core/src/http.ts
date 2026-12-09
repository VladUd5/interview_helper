import { createHash, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyReply } from 'fastify';
import type { Logger } from 'pino';
import { z } from 'zod';
import { CORE_ERROR_STATUS, CoreError, DESKTOP_SUMMARY_MAX_CHARS, meetingEventSchema, type ActiveSession, type UserDto } from '@ia/shared';
import type { Db } from './db.js';
import type { CoreConfig } from './config.js';
import type { Mailer } from './auth/mailer.js';
import { confirmCode, requestCode } from './auth/codes.js';
import { listCatalog } from './catalog.js';
import { clearContext, getContext, setContextText } from './contexts.js';
import { getLanguage, setLanguage } from './settings.js';
import { resumeSession, closeSessionRuntime, closeMeeting, endSession, getActiveSession, openMeeting, resumeMeeting, startSession } from './meetings.js';
import { ingestEvents } from './events.js';
import { addSamples, addTransportProbes } from './latency.js';
import { saveFile } from './files.js';
import { isUuid } from './ids.js';
import { cabinetPlugin, CABINET_PREFIX } from './cabinet.js';
import { cabinetPage } from './cabinet-page.js';
import { findDocumentFragments } from './documents.js';
import { desktopAccountPlugin, DESKTOP_ACCOUNT_PREFIX } from './desktop-account.js';
import { findDesktopDocumentFragments } from './desktop-documents.js';
import { claimDesktopSummary, finishDesktopSummary } from './desktop-summaries.js';
import { claimEvidenceReview, finishEvidenceReview } from './evidence-review-jobs.js';

const FILE_BODY_LIMIT = 11 * 1024 * 1024;
const ACTIVE_SESSION_CACHE_MAX = 512;

const uuid = z.string().refine(isUuid, 'must be a uuid');
const email = z.string().min(1).max(320);
const userParams = z.object({ id: uuid });
const samples = z.object({
  samples: z.array(z.object({ model: z.string().min(1), firstTokenMs: z.number().min(0).max(2_147_483_647), at: z.number().min(0).max(8_640_000_000_000_000) })),
});

const digest = (s: string): Buffer => createHash('sha256').update(s).digest();

export function createCoreApp(a: { db: Db; signer: { sign(u: UserDto): Promise<string>; jwks(): { keys: object[] } };
  mailer: Mailer; config: CoreConfig; log: Logger }) {
  const { db, signer, mailer, config, log } = a;
  // Request bodies carry meeting texts: Fastify's request log lists only method and url, and no handler logs a body.
  const app = Fastify({ loggerInstance: log, bodyLimit: FILE_BODY_LIMIT });
  const activeSessionCache = new Map<string, { value: ActiveSession; expiresAt: number }>();
  const invalidateActiveSession = (userId?: string): void => {
    if (userId) activeSessionCache.delete(userId);
    else activeSessionCache.clear();
  };

  app.addContentTypeParser(/^image\//, { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, req, reply: FastifyReply) => {
    if (err instanceof CoreError) {
      const status = CORE_ERROR_STATUS[err.code];
      if (status) return reply.code(status).send({ error: err.code, message: err.message });
    }
    if (err instanceof z.ZodError) return reply.code(400).send({ error: 'invalid', message: 'Неверный запрос' });
    if (err.code === '23503' || err.code === '22P02') return reply.code(404).send({ error: 'not_found', message: 'Не найдено' });
    if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
      return reply.code(400).send({ error: 'invalid', message: 'Неверный запрос' });
    }
    log.error({ name: err.name, code: err.code, method: req.method, url: req.routeOptions.url }, 'request failed');
    return reply.code(500).send({ error: 'internal', message: 'Внутренняя ошибка' });
  });

  app.get('/healthz', { logLevel: 'warn' }, async (_req, reply) => {
    try {
      await db.query('select 1');
      return { ok: true };
    } catch {
      return reply.code(503).send({ ok: false });
    }
  });

  const reviewCredential = config.reviewWorkerSecret;
  const reviewSecret = reviewCredential && reviewCredential !== config.nodeSecret ? digest(reviewCredential) : null;

  void app.register(cabinetPage);
  void app.register(desktopAccountPlugin, {
    prefix: DESKTOP_ACCOUNT_PREFIX, db, signer, evidenceReviewEnabled: reviewSecret !== null,
    logSerializers: { req: (req: { method: string; url: string }) => `${req.method} ${req.url.split('?')[0]}` },
  });
  void app.register(cabinetPlugin, {
    prefix: CABINET_PREFIX, db, signer, mailer, config, evidenceReviewEnabled: reviewSecret !== null,
    // Do not log query strings, headers or bodies on browser-facing routes.
    logSerializers: { req: (req: { method: string; url: string }) => `${req.method} ${req.url.split('?')[0]}` },
  });

  void app.register(async (worker) => {
    worker.addHook('onRequest', async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const given = req.headers['x-review-worker-secret'];
      if (!reviewSecret || typeof given !== 'string' || !timingSafeEqual(digest(given), reviewSecret)) {
        return reply.code(401).send({ error: 'unauthorized', message: 'Нет доступа' });
      }
    });
    worker.post('/claim', { bodyLimit: 1024, logLevel: 'warn' }, async (req) => {
      z.strictObject({}).parse(req.body ?? {});
      return claimEvidenceReview(db);
    });
    worker.post('/finish', { bodyLimit: 450_000 }, async (req) => {
      const job = { meetingId: uuid, token: uuid };
      const input = z.discriminatedUnion('outcome', [
        z.strictObject({ ...job, outcome: z.literal('completed'), items: z.unknown() }),
        z.strictObject({ ...job, outcome: z.literal('retryable') }),
        z.strictObject({ ...job, outcome: z.literal('failed') }),
      ]).parse(req.body);
      return finishEvidenceReview(db, input);
    });
  }, { prefix: '/internal/review-worker' });

  const secret = digest(config.nodeSecret);
  const hasNodeSecret = (given: unknown) => config.nodeSecret !== '' && typeof given === 'string' && timingSafeEqual(digest(given), secret);
  app.post('/service/document-search', { bodyLimit: 24_000 }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!hasNodeSecret(req.headers['x-node-secret'])) return reply.code(401).send({ error: 'unauthorized', message: 'Нет доступа' });
    const { meetingId, query } = z.object({ meetingId: uuid, query: z.string().trim().min(1).max(2_000) }).strict().parse(req.body);
    const { rows: [meeting] } = await db.query<{ user_id: string }>(
      `select m.user_id from meetings m join users u on u.id = m.user_id
       join allowed_emails a on a.email = u.email where m.id = $1 and m.state = 'active'`, [meetingId]);
    return { fragments: meeting ? await findDocumentFragments(db, meeting.user_id, query) : [] };
  });
  void app.register(async (r) => {
    r.addHook('onRequest', async (req, reply) => {
      const given = req.headers['x-node-secret'];
      const ok = hasNodeSecret(given);
      if (!ok) return reply.code(401).send({ error: 'unauthorized', message: 'Нет доступа' });
    });

    r.post('/auth/start', async (req) => {
      const { email: addr } = z.object({ email }).parse(req.body);
      const { code } = await requestCode(db, addr, new Date(), config.devFixedCode);
      await mailer.sendCode(addr, code);
      return { ok: true };
    });
    r.post('/auth/confirm', async (req) => {
      const b = z.object({ email, code: z.string().min(1).max(32) }).parse(req.body);
      const user = await confirmCode(db, b.email, b.code, new Date());
      return { token: await signer.sign(user), user };
    });
    r.get('/auth/jwks', async () => signer.jwks());

    r.post('/desktop/document-search', { bodyLimit: 24000 }, async (req) => {
      const input = z.object({ userId: uuid, meetingId: uuid,
        query: z.string().trim().min(1).max(2000) }).strict().parse(req.body);
      return { fragments: await findDesktopDocumentFragments(db, input) };
    });

    // Desktop lifecycle and model job execution are service-to-service only.
    r.post('/desktop/summary/claim', async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const input = z.object({ userId: uuid, meetingId: uuid }).strict().parse(req.body);
      return claimDesktopSummary(db, input);
    });
    r.post('/desktop/summary/finish', async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const input = z.object({ userId: uuid, meetingId: uuid, token: uuid,
        text: z.string().trim().min(1).max(DESKTOP_SUMMARY_MAX_CHARS).nullable() }).strict().parse(req.body);
      return finishDesktopSummary(db, input);
    });
    r.get('/desktop/active', { logLevel: 'warn' }, async (req, reply) => {
      const { userId } = z.object({ userId: uuid }).strict().parse(req.query);
      reply.header('Cache-Control', 'no-store');
      const ttlMs = config.activeSessionCacheTtlMs;
      if (ttlMs > 0) {
        const cached = activeSessionCache.get(userId);
        if (cached && cached.expiresAt > Date.now()) return cached.value;
        activeSessionCache.delete(userId);
      }
      const value = await getActiveSession(db, userId, config.nodeSecret, new Date());
      if (ttlMs > 0) {
        if (activeSessionCache.size >= ACTIVE_SESSION_CACHE_MAX) {
          const oldest = activeSessionCache.keys().next().value;
          if (oldest !== undefined) activeSessionCache.delete(oldest);
        }
        activeSessionCache.set(userId, { value, expiresAt: Date.now() + ttlMs });
      }
      return value;
    });
    r.post('/desktop/start', async (req) => {
      const input = z.object({
        userId: uuid, commandLease: z.string().min(1).max(4096), opId: uuid,
        contextRevision: z.string().min(1).max(256), replaceExpectedId: uuid.optional(),
        runtimeId: uuid,
      }).strict().parse(req.body);
      try { return await startSession(db, input, config.nodeSecret, new Date()); }
      finally { invalidateActiveSession(input.userId); }
    });
    r.post('/desktop/resume', async (req) => {
      const input = z.object({
        userId: uuid, meetingId: uuid, expectedEpoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1),
        commandLease: z.string().min(1).max(2048), opId: uuid, runtimeId: uuid,
        contextRevision: z.string().min(1).max(200),
      }).strict().parse(req.body);
      try { return await resumeSession(db, input, config.nodeSecret, new Date()); }
      finally { invalidateActiveSession(input.userId); }
    });
    r.post('/desktop/runtime-close', async (req) => {
      const input = z.object({
        userId: uuid, meetingId: uuid, expectedEpoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        runtimeId: uuid, reason: z.enum(['user', 'node']),
      }).strict().parse(req.body);
      try { return await closeSessionRuntime(db, input, new Date()); }
      finally { invalidateActiveSession(input.userId); }
    });
    r.post('/desktop/end', async (req) => {
      const input = z.object({
        userId: uuid, meetingId: uuid, expectedEpoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        commandLease: z.string().min(1).max(4096), opId: uuid,
      }).strict().parse(req.body);
      try { return await endSession(db, input, config.nodeSecret, new Date()); }
      finally { invalidateActiveSession(input.userId); }
    });

    r.get('/users/:id/language', async (req) => ({ language: await getLanguage(db, userParams.parse(req.params).id) }));
    r.put('/users/:id/language', async (req) => {
      const { id } = userParams.parse(req.params);
      await setLanguage(db, id, z.object({ language: z.string() }).parse(req.body).language);
      return { ok: true };
    });

    r.get('/users/:id/context', async (req) => getContext(db, userParams.parse(req.params).id));
    r.put('/users/:id/context', async (req) => {
      const { id } = userParams.parse(req.params);
      await setContextText(db, id, z.object({ text: z.string() }).parse(req.body).text);
      return { ok: true };
    });
    r.delete('/users/:id/context', async (req) => {
      await clearContext(db, userParams.parse(req.params).id);
      return { ok: true };
    });

    r.post('/meetings', async (req) => {
      const b = z.object({ userId: uuid, title: z.string() }).parse(req.body);
      try { return await openMeeting(db, { ...b, now: new Date() }); }
      finally { invalidateActiveSession(b.userId); }
    });
    r.get('/meetings/:id/resume', async (req) => {
      try { return await resumeMeeting(db, z.object({ id: z.string() }).parse(req.params).id, new Date()); }
      finally { invalidateActiveSession(); }
    });
    r.post('/meetings/:id/close', async (req) => {
      const { id } = z.object({ id: z.string() }).parse(req.params);
      try {
        await closeMeeting(db, id, z.object({ reason: z.enum(['user', 'node']) }).parse(req.body).reason, new Date());
        return { ok: true };
      } finally {
        invalidateActiveSession();
      }
    });

    r.post('/events', { logLevel: 'warn' }, async (req) => {
      const { events } = z.object({ events: z.array(meetingEventSchema) }).parse(req.body);
      return ingestEvents(db, events, new Date());
    });
    r.post('/latency', { logLevel: 'warn' }, async (req) => {
      await addSamples(db, 'probe', samples.parse(req.body).samples);
      return { ok: true };
    });

    r.post('/transport-latency', { logLevel: 'warn' }, async (req) => {
      const body = z.object({ samples: z.array(z.object({
        provider: z.enum(['getapi', 'polza', 'getapi-ru']),
        rttMs: z.number().int().min(0).max(10000).nullable(),
        at: z.number().int().min(0).max(8_640_000_000_000_000),
      })).max(3) }).parse(req.body);
      await addTransportProbes(db, body.samples);
      return { ok: true };
    });

    r.post('/files', async (req) => {
      const { meetingId } = z.object({ meetingId: z.string().min(1) }).parse(req.query);
      if (!Buffer.isBuffer(req.body)) throw new CoreError('invalid', 'Допустимы только изображения jpeg и png');
      const mime = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
      return saveFile(db, config.filesDir, { meetingId, mime, data: req.body });
    });

    r.get('/catalog', async () => listCatalog(db, { enabledOnly: true }));
  }, { prefix: '/internal' });

  return app;
}
