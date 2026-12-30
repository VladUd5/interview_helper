import { createHash, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyReply } from 'fastify';
import type { Logger } from 'pino';
import { z } from 'zod';
import { CORE_ERROR_STATUS, CoreError, DESKTOP_SUMMARY_MAX_CHARS, meetingEventSchema, verifyToken, type ActiveSession } from '@ia/shared';
import { readDbPoolStats, type Db } from './db.js';
import { createCoreMetrics, formatCoreMetricsPrometheus } from './metrics.js';
import type { CoreConfig } from './config.js';
import type { Mailer } from './auth/mailer.js';
import { commercialAuthIp, confirmLogin, deliverLoginCode } from './auth/codes.js';
import { assertAccountAccess, authenticateAccount, bearerToken, readAccessibleAccount, type AccountSigner } from './account-access.js';
import { setCommercialPolicy } from './commercial-policy.js';
import { desktopPasswordPlugin } from './account-password.js';
import { syncCommercialPlans } from './entitlements.js';
import { createYooKassa, type YooKassa } from './billing-yookassa.js';
import { registerPaymentWebhook } from './billing-routes.js';
import { listCatalog } from './catalog.js';
import { clearContext, getContext, setContextText } from './contexts.js';
import { getLanguage, setLanguage } from './settings.js';
import { resumeSession, closeSessionRuntime, closeMeeting, endSession, getActiveSession, openMeeting, resumeMeeting, startSession } from './meetings.js';
import { ingestEvents } from './events.js';
import { addSamples, addTransportProbes, readProviderTransportStatus, type ProviderTransportStatus } from './latency.js';
import { readModelAnalytics, type ModelUsageEntry } from './model-analytics.js';
import { saveFile } from './files.js';
import { isUuid } from './ids.js';
import { cabinetPlugin, CABINET_PREFIX } from './cabinet.js';
import { cabinetPage } from './cabinet-page.js';
import { sitePage } from './site-page.js';
import { findDocumentFragments } from './documents.js';
import { desktopAccountPlugin, DESKTOP_ACCOUNT_PREFIX } from './desktop-account.js';
import { desktopBrowserAuthPlugin, DESKTOP_BROWSER_AUTH_PREFIX } from './desktop-browser-auth.js';
import { searchDesktopDocuments } from './desktop-documents.js';
import { DEFAULT_DESKTOP_SEMANTIC_BUDGET_MS } from './document-retrieval.js';
import { claimDesktopSummary, finishDesktopSummary } from './desktop-summaries.js';
import {
  authorizeEvidenceReviewCall,
  evidenceReviewWorkerClaimSchema,
  claimEvidenceReview,
  claimEvidenceReviewV2,
  finishEvidenceReview,
  finishEvidenceReviewChunk,
  finishEvidenceReviewChunkSchema,
  finishEvidenceReviewSynthesis,
  finishEvidenceReviewSynthesisSchema,
} from './evidence-review-jobs.js';
import {
  DEFAULT_REVIEW_WORKER_HEARTBEAT_TTL_SECONDS,
  MAX_REVIEW_WORKER_HEARTBEAT_TTL_SECONDS,
  getReviewWorkerHealth,
  recordReviewWorkerHeartbeat,
  reviewWorkerHeartbeatSchema,
} from './review-worker-health.js';
import {
  createDisabledEmbeddingProvider,
  createEmbeddingProvider,
  type EmbeddingProvider,
} from './embedding-provider.js';
import { classifyRateLimitRoute, extractCandidateToken, RateLimiter, resolveClientIp } from './rate-limit.js';
import { downloadsPlugin } from './downloads.js';
import { DesktopRelease } from './desktop-release.js';
import { registerRuntimeUsage } from './runtime-usage.js';
import { registerPracticeWorkerRoutes } from './practice-routes.js';
import { hhInternalWorkerRoutes } from './hh/internal-routes.js';

const FILE_BODY_LIMIT = 11 * 1024 * 1024;
const ACTIVE_SESSION_CACHE_MAX = 512;
const ACTIVE_SESSION_VERSION_MAX = 2_048;

const uuid = z.string().refine(isUuid, 'must be a uuid');
const email = z.string().min(1).max(320);
const commercialEmail = email.trim().email();
const otpConfirmation = z.string().trim().regex(/^\d{6}$/);
const authClientIp = z.string().min(1).max(64).optional();

class InvalidNodeAccount extends Error {}
const userParams = z.object({ id: uuid });
const samples = z.object({
  samples: z.array(z.object({ model: z.string().min(1), firstTokenMs: z.number().min(0).max(2_147_483_647), at: z.number().min(0).max(8_640_000_000_000_000) })),
});

const digest = (s: string): Buffer => createHash('sha256').update(s).digest();

export interface CoreAppOptions {
  paymentProvider?: YooKassa;
  db: Db;
  signer: AccountSigner;
  mailer: Mailer;
  config: CoreConfig;
  log: Logger;
  embeddingProvider?: EmbeddingProvider;
  now?: () => number;
}

export function createCoreApp(a: CoreAppOptions) {
  const { db, signer, mailer, config, log } = a;
  const nowMs = a.now ?? (() => Date.now());
  setCommercialPolicy(db, config.commercial);
  const commercial = config.commercial.mode === 'commercial';
  const ownedEmbeddingProvider = !a.embeddingProvider;
  const embeddingProvider = a.embeddingProvider
    ?? (config.embedding ? createEmbeddingProvider(config.embedding) : createDisabledEmbeddingProvider());
  const reviewHeartbeatTtlSeconds = config.reviewWorkerHeartbeatTtlMs !== undefined
    ? Math.max(1, Math.min(MAX_REVIEW_WORKER_HEARTBEAT_TTL_SECONDS, Math.floor(config.reviewWorkerHeartbeatTtlMs / 1_000)))
    : DEFAULT_REVIEW_WORKER_HEARTBEAT_TTL_SECONDS;

  // Request bodies carry meeting texts: Fastify's request log lists only method and url, and no handler logs a body.
  const app = Fastify({ loggerInstance: log, bodyLimit: FILE_BODY_LIMIT });
  const paymentStop = new AbortController();
  const billing = {
    db, policy: config.commercial, now: () => new Date(nowMs()),
    provider: config.commercial.billingEnabled
      ? a.paymentProvider ?? createYooKassa({ ...config.commercial, signal: paymentStop.signal })
      : undefined,
  };
  app.addHook('onReady', async () => syncCommercialPlans(db, config.commercial));
  app.addHook('preClose', async () => { paymentStop.abort(); });
  const activeSessionCache = new Map<string, { value: ActiveSession; expiresAt: number }>();
  let globalActiveSessionVersion = 0;
  const userActiveSessionVersion = new Map<string, number>();
  const coreMetrics = createCoreMetrics();
  const rateLimiter = config.rateLimitEnabled
    ? new RateLimiter({ windowMs: config.rateLimitWindowMs, now: nowMs })
    : null;

  const invalidateActiveSession = (userId?: string): void => {
    if (userId) {
      activeSessionCache.delete(userId);
      if (!userActiveSessionVersion.has(userId) && userActiveSessionVersion.size >= ACTIVE_SESSION_VERSION_MAX) {
        globalActiveSessionVersion += 1;
        userActiveSessionVersion.clear();
      }
      userActiveSessionVersion.set(userId, (userActiveSessionVersion.get(userId) ?? 0) + 1);
    } else {
      activeSessionCache.clear();
      globalActiveSessionVersion += 1;
    }
  };

  app.addHook('onClose', async () => {
    activeSessionCache.clear();
    userActiveSessionVersion.clear();
    rateLimiter?.clear();
    if (ownedEmbeddingProvider) embeddingProvider.close();
  });

  if (rateLimiter) {
    const jwks = signer.jwks();
    app.addHook('onRequest', async (req, reply) => {
      const group = classifyRateLimitRoute(req.url);
      if (!group) return;
      const clientIp = resolveClientIp(req.ip, req.headers['x-forwarded-for']);
      let authUserId: string | null = null;
      if (group !== 'auth' && group !== 'auth-poll') {
        const candidate = extractCandidateToken({
          authorization: req.headers.authorization,
          cookie: req.headers.cookie,
        });
        if (candidate) {
          try {
            authUserId = (await verifyToken(jwks, candidate)).userId;
          } catch {
            authUserId = null;
          }
        }
      }
      let bucketKey: string;
      let limit: number;
      if (group === 'auth') {
        bucketKey = `auth:${clientIp}`;
        limit = config.rateLimitAuthMaxRequests;
      } else if (group === 'auth-poll') {
        bucketKey = `auth-poll:${clientIp}`;
        limit = Math.max(60, config.rateLimitAuthMaxRequests * 3);
      } else if (group === 'download') {
        bucketKey = authUserId ? `download:u:${authUserId}` : `download:ip:${clientIp}`;
        limit = authUserId ? config.rateLimitDownloadAuthMaxRequests : config.rateLimitDownloadMaxRequests;
      } else {
        bucketKey = authUserId ? `api:u:${authUserId}` : `api:ip:${clientIp}`;
        limit = authUserId ? config.rateLimitAuthUserMaxRequests : config.rateLimitMaxRequests;
      }
      const decision = rateLimiter.check(bucketKey, limit);
      reply.header('X-RateLimit-Limit', String(decision.limit));
      reply.header('X-RateLimit-Remaining', String(decision.remaining));
      if (!decision.allowed) {
        reply.header('Retry-After', String(decision.retryAfterSec));
        return reply.code(429).send({
          error: 'rate_limited',
          message: 'Слишком много запросов. Попробуйте позже.',
        });
      }
    });
  }

  app.addHook('onResponse', async (req, reply) => {
    coreMetrics.recordStatus(reply.statusCode);
    const route = req.routeOptions.url ?? '';
    if (
      (req.method === 'POST' && route === `${CABINET_PREFIX}/auth/logout`)
      || (req.method === 'DELETE' && (route === `${CABINET_PREFIX}/meetings/:id` || route === `${DESKTOP_ACCOUNT_PREFIX}/history/:meetingId`))
      || ((route.startsWith(DESKTOP_ACCOUNT_PREFIX) || route.startsWith(CABINET_PREFIX))
        && (reply.statusCode === 401 || reply.statusCode === 403))
    ) {
      invalidateActiveSession();
    }
  });

  app.addContentTypeParser(/^image\//, { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, req, reply: FastifyReply) => {
    if (err instanceof InvalidNodeAccount) {
      return reply.code(401).send({ error: 'unauthorized', message: 'Войдите в приложение' });
    }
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

  const reviewCredential = config.reviewWorkerSecret;
  const reviewSecret = reviewCredential && reviewCredential !== config.nodeSecret ? digest(reviewCredential) : null;

  app.get('/healthz', { logLevel: 'warn' }, async (_req, reply) => {
    try {
      await db.query('select 1');
      if (!reviewSecret) return { ok: true };
      const health = await getReviewWorkerHealth(db, {
        minProtocolVersion: 2,
        ttlSeconds: reviewHeartbeatTtlSeconds,
      });
      return {
        ok: true,
        reviewWorker: {
          online: health.workerOnline,
          compatible: health.compatibleWorkerOnline,
          workerOnline: health.workerOnline,
          compatibleWorkerOnline: health.compatibleWorkerOnline,
          modelReady: health.modelReady,
          modelStatus: health.modelStatus,
          protocolVersion: health.maxProtocolVersion,
          lastPollAt: health.lastPollAt,
          lastError: health.lastError,
        },
      };
    } catch {
      return reply.code(503).send({ ok: false });
    }
  });

  void app.register(cabinetPage);
  void app.register(async gateway => registerPaymentWebhook(gateway, billing));
  const release = new DesktopRelease(config.downloadsDir, config.desktopRelease, commercial);
  void app.register(sitePage, { db, release });
  if (config.downloadsDir) {
    void app.register(downloadsPlugin, {
      release,
      downloadsDir: config.downloadsDir,
      maxConcurrent: config.downloadMaxConcurrent,
      maxConcurrentPerIp: config.downloadMaxConcurrentPerIp,
      maxBytesPerSec: config.downloadMaxBytesPerSec,
    });
  }
  const desktopPluginOpts = {
    billing,
    prefix: DESKTOP_ACCOUNT_PREFIX,
    db,
    signer,
    evidenceReviewEnabled: reviewSecret !== null,
    embeddingProvider,
    reviewWorkerHeartbeatTtlSeconds: reviewHeartbeatTtlSeconds,
    now: nowMs,
    onInvalidateActiveSession: invalidateActiveSession,
    logSerializers: { req: (req: { method: string; url: string }) => `${req.method} ${req.url.split('?')[0]}` },
  };
  void app.register(desktopAccountPlugin, desktopPluginOpts);
  void app.register(desktopPasswordPlugin, {
    prefix: DESKTOP_ACCOUNT_PREFIX + '/auth', db, signer, config, now: nowMs,
    logSerializers: desktopPluginOpts.logSerializers,
  });
  void app.register(desktopBrowserAuthPlugin, {
    prefix: DESKTOP_BROWSER_AUTH_PREFIX,
    now: nowMs,
    db,
    signer,
    config,
    logSerializers: { req: (req: { method: string; url: string }) => `${req.method} ${req.url.split('?')[0]}` },
  });
  const cabinetPluginOpts = {
    billing,
    prefix: CABINET_PREFIX,
    db,
    signer,
    mailer,
    config,
    evidenceReviewEnabled: reviewSecret !== null,
    embeddingProvider,
    reviewWorkerHeartbeatTtlSeconds: reviewHeartbeatTtlSeconds,
    now: nowMs,
    onInvalidateActiveSession: invalidateActiveSession,
    // Do not log query strings, headers or bodies on browser-facing routes.
    logSerializers: { req: (req: { method: string; url: string }) => `${req.method} ${req.url.split('?')[0]}` },
  };
  void app.register(cabinetPlugin, cabinetPluginOpts);

  void app.register(async (worker) => {
    worker.addHook('onRequest', async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const given = req.headers['x-review-worker-secret'];
      if (!reviewSecret || typeof given !== 'string' || !timingSafeEqual(digest(given), reviewSecret)) {
        return reply.code(401).send({ error: 'unauthorized', message: 'Нет доступа' });
      }
    });
    registerPracticeWorkerRoutes(worker, db);
    worker.post('/authorize', { bodyLimit: 1024, logLevel: 'warn' }, async req => authorizeEvidenceReviewCall(db, req.body));
    worker.post('/claim', { bodyLimit: 1024, logLevel: 'warn' }, async (req) => {
      const input = evidenceReviewWorkerClaimSchema.parse(req.body ?? {});
      return claimEvidenceReview(db, input.identity);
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
    worker.post('/heartbeat', { bodyLimit: 2_048, logLevel: 'warn' }, async (req) => {
      const input = reviewWorkerHeartbeatSchema.parse(req.body);
      await recordReviewWorkerHeartbeat(db, input);
      return { ok: true };
    });
    worker.post('/v2/claim', { bodyLimit: 1024, logLevel: 'warn' }, async (req) => {
      const input = evidenceReviewWorkerClaimSchema.parse(req.body ?? {});
      return claimEvidenceReviewV2(db, { identity: input.identity });
    });
    worker.post('/v2/finish-chunk', { bodyLimit: 500_000 }, async (req) => {
      const input = finishEvidenceReviewChunkSchema.parse(req.body);
      return finishEvidenceReviewChunk(db, input);
    });
    worker.post('/v2/finish-synthesis', { bodyLimit: 500_000 }, async (req) => {
      const input = finishEvidenceReviewSynthesisSchema.parse(req.body);
      return finishEvidenceReviewSynthesis(db, input);
    });
  }, { prefix: '/internal/review-worker' });

  void app.register(hhInternalWorkerRoutes, {
    prefix: '/internal/hh-worker',
    db,
    workerSecret: config.hhWorkerSecret ?? '',
    nodeSecret: config.nodeSecret,
    encryptionKeyRaw: config.hhSessionEncryptionKey ?? '',
    nodeEnv: config.nodeEnv,
    now: nowMs,
  });

  const secret = digest(config.nodeSecret);
  const hasNodeSecret = (given: unknown) => config.nodeSecret !== '' && typeof given === 'string' && timingSafeEqual(digest(given), secret);
  registerRuntimeUsage(app, { db, jwks: () => signer.jwks(), hasNodeSecret, now: () => new Date(nowMs()) });

  async function verifyNodeAccount(authorization: string | undefined, userId: string, requireConsent = false) {
    const account = await authenticateAccount(db, signer.jwks(), bearerToken(authorization), new Date(nowMs()));
    if (!account || account.user.id !== userId) throw new InvalidNodeAccount();
    if (requireConsent) await assertAccountAccess(db, userId, { requireConsent: true });
    return account;
  }

  async function assertNodeAccount(authorization: string | undefined, userId: string, requireConsent = false) {
    if (!commercial) return;
    try {
      return await verifyNodeAccount(authorization, userId, requireConsent);
    } catch (error) {
      invalidateActiveSession(userId);
      throw error;
    }
  }

  async function assertNodeMeeting(authorization: string | undefined, meetingId: string, requireConsent = false): Promise<void> {
    if (!commercial) return;
    if (!isUuid(meetingId)) throw new CoreError('not_found');
    const { rows: [meeting] } = await db.query<{ user_id: string }>('select user_id from meetings where id = $1', [meetingId]);
    if (!meeting) throw new CoreError('not_found');
    await assertNodeAccount(authorization, meeting.user_id, requireConsent);
  }

  app.get('/internal/metrics', { logLevel: 'warn' }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!hasNodeSecret(req.headers['x-node-secret'])) {
      return reply.code(401).send({ error: 'unauthorized', message: 'Нет доступа' });
    }
    let reviewWorkerOnline: boolean | null = null;
    let reviewWorkerSummary: {
      online: boolean;
      compatible: boolean;
      modelReady: boolean;
      modelStatus: 'verified' | 'unknown' | 'unavailable';
      lastError: string | null;
    } | null = null;
    if (reviewSecret) {
      try {
        const health = await getReviewWorkerHealth(db, {
          minProtocolVersion: 2,
          ttlSeconds: reviewHeartbeatTtlSeconds,
        });
        reviewWorkerOnline = health.compatibleWorkerOnline;
        reviewWorkerSummary = {
          online: health.workerOnline,
          compatible: health.compatibleWorkerOnline,
          modelReady: health.modelReady,
          modelStatus: health.modelStatus,
          lastError: health.lastError,
        };
      } catch {
        reviewWorkerOnline = false;
      }
    }
    const snapshot = coreMetrics.read({
      dbPool: readDbPoolStats(db),
      activeSessionCacheSize: activeSessionCache.size,
      reviewWorkerOnline,
    });
    const query = req.query as Record<string, unknown> | undefined;
    const accept = req.headers.accept ?? '';
    if (query?.format === 'prom' || accept.includes('text/plain') || accept.includes('application/openmetrics-text')) {
      return reply.type('text/plain; version=0.0.4; charset=utf-8').send(formatCoreMetricsPrometheus(snapshot));
    }
    let providerTransport: ProviderTransportStatus[] = [];
    try {
      providerTransport = await readProviderTransportStatus(db);
    } catch {
      providerTransport = [];
    }
    let models: ModelUsageEntry[] = [];
    try {
      models = await readModelAnalytics(db);
    } catch {
      models = [];
    }
    return {
      ...snapshot,
      providerTransport,
      models,
      ...(reviewWorkerSummary ? { reviewWorker: reviewWorkerSummary } : {}),
    };
  });

  app.post('/service/document-search', { bodyLimit: 24_000 }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!hasNodeSecret(req.headers['x-node-secret'])) return reply.code(401).send({ error: 'unauthorized', message: 'Нет доступа' });
    const { meetingId, query, budgetMs } = z.object({
      meetingId: uuid,
      query: z.string().trim().min(1).max(2_000),
      budgetMs: z.number().int().min(20).max(5_000).optional(),
    }).strict().parse(req.body);
    const { rows: [meeting] } = await db.query<{ user_id: string }>(
      "select user_id from meetings where id = $1 and state = 'active'", [meetingId]);
    if (!meeting || !(await readAccessibleAccount(db, meeting.user_id, { requireConsent: true }))) return { fragments: [] };
    await assertNodeAccount(req.headers.authorization, meeting.user_id, true);
    const semanticBudgetMs = Math.max(
      15,
      Math.min(
        config.ragEmbeddingQueryTimeoutMs,
        budgetMs !== undefined ? Math.max(15, budgetMs - 25) : DEFAULT_DESKTOP_SEMANTIC_BUDGET_MS,
      ),
    );
    const controller = new AbortController();
    const onClose = () => {
      if (!reply.raw.writableEnded) controller.abort();
    };
    reply.raw.once('close', onClose);
    try {
      return {
        fragments: await findDocumentFragments(db, meeting.user_id, query, {
          embeddingProvider,
          semanticBudgetMs,
          signal: controller.signal,
        }),
      };
    } finally {
      reply.raw.off('close', onClose);
      controller.abort();
    }
  });
  void app.register(async (r) => {
    r.addHook('onRequest', async (req, reply) => {
      const given = req.headers['x-node-secret'];
      const ok = hasNodeSecret(given);
      if (!ok) return reply.code(401).send({ error: 'unauthorized', message: 'Нет доступа' });
    });

    const assertSessionOwnerAllowed = async (userId: string): Promise<void> => {
      try {
        await assertAccountAccess(db, userId, { requireConsent: true });
      } catch (error) {
        invalidateActiveSession(userId);
        throw error;
      }
    };

    r.post('/auth/start', { bodyLimit: 1024 }, async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const { email: addr, clientIp } = z.object({ email: commercial ? commercialEmail : email, clientIp: authClientIp }).strict().parse(req.body);
      const effectiveIp = commercialAuthIp(clientIp ?? req.ip, undefined);
      if (rateLimiter && effectiveIp) {
        const decision = rateLimiter.check(`auth:${effectiveIp}`, config.rateLimitAuthMaxRequests);
        if (!decision.allowed) {
          reply.header('Retry-After', String(decision.retryAfterSec));
          return reply.code(429).send({ error: 'rate_limited', message: 'Слишком много запросов. Попробуйте позже.' });
        }
      }
      if (commercial && !config.smtpUrl) return reply.code(503).send({ error: 'unavailable', message: 'Почта недоступна' });
      await deliverLoginCode(db, mailer, addr, new Date(nowMs()),
        effectiveIp, config.devFixedCode);
      return { ok: true };
    });
    r.post('/auth/confirm', { bodyLimit: 1024 }, async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const b = z.object({ email: commercial ? commercialEmail : email,
        code: commercial ? otpConfirmation : z.string().min(1).max(32), clientIp: authClientIp }).strict().parse(req.body);
      const effectiveIp = commercialAuthIp(b.clientIp ?? req.ip, undefined);
      if (rateLimiter && effectiveIp) {
        const decision = rateLimiter.check(`auth:${effectiveIp}`, config.rateLimitAuthMaxRequests);
        if (!decision.allowed) {
          reply.header('Retry-After', String(decision.retryAfterSec));
          return reply.code(429).send({ error: 'rate_limited', message: 'Слишком много запросов. Попробуйте позже.' });
        }
      }
      const result = await confirmLogin(db, b.email, b.code, new Date(nowMs()), {
        signer, tokenTtlMs: config.tokenTtlMs, ip: effectiveIp,
      });
      invalidateActiveSession(result.user.id);
      return result;
    });
    r.get('/auth/jwks', async () => signer.jwks());
    r.post('/auth/verify', { bodyLimit: 1024, logLevel: 'warn' }, async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const { userId, requireConsent } = z.object({ userId: uuid, requireConsent: z.boolean().optional() }).strict().parse(req.body);
      return { user: (await verifyNodeAccount(req.headers.authorization, userId, requireConsent)).user };
    });

    r.post('/desktop/document-search', { bodyLimit: 24000 }, async (req, reply) => {
      const input = z.object({
        userId: uuid,
        meetingId: uuid,
        query: z.string().trim().min(1).max(2000),
        budgetMs: z.number().int().min(20).max(5_000).optional(),
      }).strict().parse(req.body);
      await assertNodeAccount(req.headers.authorization, input.userId, true);
      const semanticBudgetMs = Math.max(
        15,
        Math.min(
          config.ragEmbeddingQueryTimeoutMs,
          input.budgetMs !== undefined ? Math.max(15, input.budgetMs - 25) : DEFAULT_DESKTOP_SEMANTIC_BUDGET_MS,
        ),
      );
      const controller = new AbortController();
      const onClose = () => {
        if (!reply.raw.writableEnded) controller.abort();
      };
      reply.raw.once('close', onClose);
      try {
        const result = await searchDesktopDocuments(db, {
          userId: input.userId,
          meetingId: input.meetingId,
          query: input.query,
        }, {
          embeddingProvider,
          semanticBudgetMs,
          signal: controller.signal,
        });
        return { fragments: result.fragments, mode: result.mode };
      } finally {
        reply.raw.off('close', onClose);
        controller.abort();
      }
    });

    // Desktop lifecycle and model job execution are service-to-service only.
    r.post('/desktop/summary/claim', async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const input = z.object({ userId: uuid, meetingId: uuid }).strict().parse(req.body);
      await assertNodeAccount(req.headers.authorization, input.userId, true);
      return claimDesktopSummary(db, input);
    });
    r.post('/desktop/summary/finish', async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const input = z.object({ userId: uuid, meetingId: uuid, token: uuid,
        text: z.string().trim().min(1).max(DESKTOP_SUMMARY_MAX_CHARS).nullable() }).strict().parse(req.body);
      await assertNodeAccount(req.headers.authorization, input.userId, true);
      return finishDesktopSummary(db, input);
    });
    r.get('/desktop/active', { logLevel: 'warn' }, async (req, reply) => {
      const { userId } = z.object({ userId: uuid }).strict().parse(req.query);
      reply.header('Cache-Control', 'no-store');
      await assertNodeAccount(req.headers.authorization, userId, true);
      const ttlMs = config.activeSessionCacheTtlMs;
      if (ttlMs > 0) {
        const cached = activeSessionCache.get(userId);
        const now = nowMs();
        if (cached && cached.expiresAt > now) {
          const hitGlobalVersion = globalActiveSessionVersion;
          const hitUserVersion = userActiveSessionVersion.get(userId) ?? 0;
          // Cache is read-only optimization, never authorization authority.
          await assertSessionOwnerAllowed(userId);
          if (
            globalActiveSessionVersion === hitGlobalVersion
            && (userActiveSessionVersion.get(userId) ?? 0) === hitUserVersion
            && cached.expiresAt > nowMs()
          ) {
            return structuredClone(cached.value);
          }
        } else if (cached) {
          activeSessionCache.delete(userId);
        }
      }
      const capturedGlobalVersion = globalActiveSessionVersion;
      const capturedUserVersion = userActiveSessionVersion.get(userId) ?? 0;
      const startedAt = nowMs();
      let value: ActiveSession;
      try {
        value = await getActiveSession(db, userId, config.nodeSecret, new Date(startedAt));
      } catch (err) {
        if (err instanceof CoreError && err.code === 'access_denied') {
          invalidateActiveSession(userId);
        }
        throw err;
      }
      const expiresAt = startedAt + ttlMs;
      if (
        ttlMs > 0
        && expiresAt > nowMs()
        && globalActiveSessionVersion === capturedGlobalVersion
        && (userActiveSessionVersion.get(userId) ?? 0) === capturedUserVersion
      ) {
        if (activeSessionCache.has(userId)) {
          activeSessionCache.delete(userId);
        } else if (activeSessionCache.size >= ACTIVE_SESSION_CACHE_MAX) {
          const currentNow = nowMs();
          for (const [key, entry] of activeSessionCache) {
            if (entry.expiresAt <= currentNow) activeSessionCache.delete(key);
          }
          if (activeSessionCache.size >= ACTIVE_SESSION_CACHE_MAX) {
            const oldest = activeSessionCache.keys().next().value;
            if (oldest !== undefined) activeSessionCache.delete(oldest);
          }
        }
        activeSessionCache.set(userId, { value: structuredClone(value), expiresAt });
      }
      return value;
    });
    r.post('/desktop/start', async (req) => {
      const input = z.object({
        userId: uuid, commandLease: z.string().min(1).max(4096), opId: uuid,
        contextRevision: z.string().min(1).max(256), replaceExpectedId: uuid.optional(),
        runtimeId: uuid,
      }).strict().parse(req.body);
      const account = await assertNodeAccount(req.headers.authorization, input.userId, true);
      invalidateActiveSession(input.userId);
      try { return await startSession(db, input, config.nodeSecret, new Date(nowMs()), account); }
      finally { invalidateActiveSession(input.userId); }
    });
    r.post('/desktop/resume', async (req) => {
      const input = z.object({
        userId: uuid, meetingId: uuid, expectedEpoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1),
        commandLease: z.string().min(1).max(2048), opId: uuid, runtimeId: uuid,
        contextRevision: z.string().min(1).max(200),
      }).strict().parse(req.body);
      const account = await assertNodeAccount(req.headers.authorization, input.userId, true);
      invalidateActiveSession(input.userId);
      try { return await resumeSession(db, input, config.nodeSecret, new Date(nowMs()), account); }
      finally { invalidateActiveSession(input.userId); }
    });
    r.post('/desktop/runtime-close', async (req) => {
      const input = z.object({
        userId: uuid, meetingId: uuid, expectedEpoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        runtimeId: uuid, reason: z.enum(['user', 'node']),
      }).strict().parse(req.body);
      invalidateActiveSession(input.userId);
      try { return await closeSessionRuntime(db, input, new Date(nowMs())); }
      finally { invalidateActiveSession(input.userId); }
    });
    r.post('/desktop/end', async (req) => {
      const input = z.object({
        userId: uuid, meetingId: uuid, expectedEpoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        commandLease: z.string().min(1).max(4096), opId: uuid,
      }).strict().parse(req.body);
      await assertNodeAccount(req.headers.authorization, input.userId, false);
      invalidateActiveSession(input.userId);
      try { return await endSession(db, input, config.nodeSecret, new Date(nowMs())); }
      finally { invalidateActiveSession(input.userId); }
    });

    r.get('/users/:id/language', async (req) => {
      const { id } = userParams.parse(req.params);
      await assertNodeAccount(req.headers.authorization, id);
      return { language: await getLanguage(db, id) };
    });
    r.put('/users/:id/language', async (req) => {
      const { id } = userParams.parse(req.params);
      await assertNodeAccount(req.headers.authorization, id);
      await setLanguage(db, id, z.object({ language: z.string() }).parse(req.body).language);
      return { ok: true };
    });

    r.get('/users/:id/context', async (req) => {
      const { id } = userParams.parse(req.params);
      await assertNodeAccount(req.headers.authorization, id);
      return getContext(db, id);
    });
    r.put('/users/:id/context', async (req) => {
      const { id } = userParams.parse(req.params);
      await assertNodeAccount(req.headers.authorization, id);
      await setContextText(db, id, z.object({ text: z.string() }).parse(req.body).text);
      return { ok: true };
    });
    r.delete('/users/:id/context', async (req) => {
      const { id } = userParams.parse(req.params);
      await assertNodeAccount(req.headers.authorization, id);
      await clearContext(db, id);
      return { ok: true };
    });

    r.post('/meetings', async (req) => {
      const b = z.object({ userId: uuid, title: z.string() }).parse(req.body);
      await assertNodeAccount(req.headers.authorization, b.userId, true);
      invalidateActiveSession(b.userId);
      try { return await openMeeting(db, { ...b, now: new Date(nowMs()) }); }
      finally { invalidateActiveSession(b.userId); }
    });
    r.get('/meetings/:id/resume', async (req) => {
      const { id } = z.object({ id: z.string() }).parse(req.params);
      await assertNodeMeeting(req.headers.authorization, id, true);
      invalidateActiveSession();
      try { return await resumeMeeting(db, id, new Date(nowMs())); }
      finally { invalidateActiveSession(); }
    });
    r.post('/meetings/:id/close', async (req) => {
      const { id } = z.object({ id: z.string() }).parse(req.params);
      invalidateActiveSession();
      try {
        await closeMeeting(db, id, z.object({ reason: z.enum(['user', 'node']) }).parse(req.body).reason, new Date(nowMs()));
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
        provider: z.enum(['getapi', 'polza', 'getapi-ru', 'openrouter', 'nexara']),
        rttMs: z.number().int().min(0).max(10000).nullable(),
        at: z.number().int().min(0).max(8_640_000_000_000_000),
      })).max(5) }).parse(req.body);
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
