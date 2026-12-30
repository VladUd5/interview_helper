import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { CoreError, type UserDto } from '@ia/shared';
import type { Db } from './db.js';
import type { CoreConfig } from './config.js';
import type { Mailer } from './auth/mailer.js';
import { commercialAuthIp, confirmLogin, deliverLoginCode } from './auth/codes.js';
import {
  acceptAccountConsent, assertAccountAccess, authenticateAccount, consentBodyVersionMax, readAccountAccess, revokeAccountSessions,
  type AccountSigner,
} from './account-access.js';
import {
  AccountExportUnavailable, exportAccountData, exportMeetingData, exportPracticeData, requestAccountDeletion,
} from './account-data.js';
import { nextMeetingGoal, selectMeetingGoal } from './meeting-permissions.js';
import { commercialPolicy } from './commercial-policy.js';
import { accountPasswordSchema, hasAccountPassword, setAccountPassword } from './account-password.js';
import { registerBillingRoutes } from './billing-routes.js';
import { registerPracticeRoutes } from './practice-routes.js';
import type { BillingDeps } from './billing.js';
import { approveDesktopHandoff } from './desktop-browser-auth.js';
import { isUuid } from './ids.js';
import { listCabinetMeetings, readCabinetMeeting, readCabinetMeetingRecord } from './cabinet-meetings.js';
import { activateContext, createContext, deleteContext, getContext, listContexts, setActiveContext, updateContext } from './contexts.js';
import { getModelChoices, setModel } from './settings.js';
import { readModelLatency, readSpeechLatency } from './latency.js';
import { listCatalog } from './catalog.js';
import { stripNul } from './nul.js';
import {
  deleteDocument,
  documentBytes,
  getSemanticConsent,
  listDocuments,
  MAX_DOCUMENT_BASE64,
  MAX_DOCUMENT_BYTES,
  MAX_DOCUMENTS_PER_USER,
  MAX_FRAGMENTS_PER_USER,
  requestDocumentReindex,
  searchCabinetDocuments,
  setSemanticConsent,
  SUPPORTED_DOCUMENT_FORMATS,
  uploadDocument,
} from './documents.js';
import { readEntitlements } from './entitlements.js';
import { estimateRagLatencyImpact } from './rag-latency.js';
import type { EmbeddingProvider } from './embedding-provider.js';

import { applicationRoutes } from './applications/routes.js';
import { hhCabinetRoutes } from './hh/routes.js';
import {
  deleteDesktopHistory,
  readDesktopHistory,
  readDesktopHistoryEvent,
  type ModelReconciliationNotice,
} from './desktop-account.js';
import {
  MAX_CHUNKS_BUDGET_LIMIT,
  continueEvidenceReview,
  readEvidenceReview,
  readEvidenceReviewChunks,
  requestEvidenceReviewV2,
} from './evidence-review-jobs.js';

export const CABINET_PREFIX = '/cabinet/api';
const COOKIE_NAME = 'cabinet_session';
const email = z.string().trim().max(320).email();
const login = z.object({ email }).strict();
const confirmation = z.object({ email, code: z.string().trim().regex(/^\d{6}$/) }).strict();

interface CabinetOptions {
  db: Db;
  billing?: BillingDeps;
  signer: AccountSigner;
  now?: () => number;
  mailer: Mailer;
  config: CoreConfig;
  evidenceReviewEnabled: boolean;
  embeddingProvider?: EmbeddingProvider;
  reviewWorkerHeartbeatTtlSeconds?: number;
  onInvalidateActiveSession?: (userId?: string) => void;
}

const reviewRequestBody = z.object({
  continuePartial: z.boolean().optional(),
  maxChunksBudget: z.number().int().min(1).max(MAX_CHUNKS_BUDGET_LIMIT).optional(),
  additionalChunks: z.number().int().min(1).max(MAX_CHUNKS_BUDGET_LIMIT).optional(),
}).strict();
const continueReviewBody = z.object({
  additionalChunks: z.number().int().min(1).max(MAX_CHUNKS_BUDGET_LIMIT).optional(),
}).strict();
const chunksQuery = z.object({
  offset: z.string().regex(/^\d{1,4}$/).transform(Number).pipe(z.number().int().min(0).max(5000)).optional(),
  limit: z.string().regex(/^\d{1,2}$/).transform(Number).pipe(z.number().int().min(1).max(50)).optional(),
}).strict();
const semanticSettingsBody = z.object({
  enabled: z.boolean(),
  enqueueExisting: z.boolean().optional(),
}).strict();

// The cookie contains the existing signed token, never returned in JSON or read by JS.
function cookie(value: string, config: CoreConfig, clear = false): string {
  return `${COOKIE_NAME}=${value}; Path=${CABINET_PREFIX}; HttpOnly; SameSite=Lax; Max-Age=${clear ? 0 : Math.floor(config.tokenTtlMs / 1000)}`
    + (config.nodeEnv === 'production' ? '; Secure' : '');
}

function sessionToken(header: string | undefined): string | undefined {
  const values = (header ?? '').split(';').map((part) => part.trim())
    .filter((part) => part.startsWith(`${COOKIE_NAME}=`));
  if (values.length !== 1) return undefined;
  const value = values[0]!.slice(COOKIE_NAME.length + 1);
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value) ? value : undefined;
}

export const cabinetPlugin: FastifyPluginAsync<CabinetOptions> = async (
  app,
  { db, signer, mailer, config, evidenceReviewEnabled, embeddingProvider, reviewWorkerHeartbeatTtlSeconds, onInvalidateActiveSession, now = Date.now, billing },
) => {
  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    // No CORS: a cross-origin browser cannot send this non-safelisted header.
    // Enforce it even on login/logout to prevent login CSRF and forced logout.
    if (req.method !== 'GET' && req.method !== 'HEAD'
      && (req.headers['x-cabinet-request'] !== '1' || req.headers['sec-fetch-site'] === 'cross-site')) {
      return reply.code(403).send({ error: 'forbidden', message: 'Нет доступа' });
    }
  });

  app.post('/auth/start', async (req, reply) => {
    const { email: raw } = login.parse(req.body);
    // The legacy development mailer logs codes without SMTP. Never use that fallback here.
    if (!config.smtpUrl) return reply.code(503).send({ error: 'unavailable', message: 'Почта недоступна' });
    await deliverLoginCode(db, mailer, raw, new Date(now()), commercialAuthIp(req.ip, req.headers['x-forwarded-for']), config.devFixedCode, true);
    return { ok: true };
  });

  app.post('/auth/confirm', async (req, reply) => {
    const { email: addr, code } = confirmation.parse(req.body);
    const { user, token } = await confirmLogin(db, addr, code, new Date(now()), {
      signer, tokenTtlMs: config.tokenTtlMs, ip: commercialAuthIp(req.ip, req.headers['x-forwarded-for']), allowRegistration: true,
    });
    reply.header('Set-Cookie', cookie(token, config));
    return { user };
  });

  const unauthorized = { error: 'unauthorized', message: 'Войдите в кабинет' };

  const currentSession = async (cookieHeader: string | undefined) => {
    try {
      return await authenticateAccount(db, signer.jwks(), sessionToken(cookieHeader), new Date(now()));
    } catch (error) {
      if (!(error instanceof CoreError && error.code === 'access_denied')) throw error;
    }
  };

  const currentUser = async (cookieHeader: string | undefined): Promise<UserDto | undefined> =>
    (await currentSession(cookieHeader))?.user;

  registerBillingRoutes(app, { ...(billing ?? { db, policy: commercialPolicy(db) }), currentUser });
  registerPracticeRoutes(app, { db, requireUser: async req => (await currentUser(req.headers.cookie))?.id });

  app.get('/account/goal', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    return nextMeetingGoal(db, user.id);
  });
  app.put('/account/goal', { bodyLimit: 1024 }, async (req, reply) => {
    const account = await currentSession(req.headers.cookie);
    if (!account) return reply.code(401).send(unauthorized);
    return selectMeetingGoal(db, account, req.body, new Date(now()));
  });
  for (const path of ['/account/export', '/meetings/:id/export', '/practice/sessions/:id/export'] as const) {
    app.get<{ Params: { id?: string } }>(path, async (req, reply) => {
      const account = await currentSession(req.headers.cookie);
      if (!account) return reply.code(401).send(unauthorized);
      try {
        const at = new Date(now());
        const result = path === '/account/export' ? await exportAccountData(db, account, at)
          : path === '/meetings/:id/export' ? await exportMeetingData(db, account, req.params.id!, at)
          : await exportPracticeData(db, account, req.params.id!, at);
        return reply.type('application/json; charset=utf-8')
          .header('Content-Disposition', 'attachment; filename="' + result.filename + '"').send(result.body);
      } catch (error) {
        if (!(error instanceof AccountExportUnavailable)) throw error;
        return reply.code(503).header('Retry-After', '60').send({ error: 'unavailable', message: error.message });
      }
    });
  }
  app.post('/account/delete', { bodyLimit: 1024 }, async (req, reply) => {
    const account = await currentSession(req.headers.cookie);
    if (!account) return reply.code(401).send(unauthorized);
    const result = await requestAccountDeletion(db, account, req.body, new Date(now()));
    reply.header('Set-Cookie', cookie('', config, true));
    onInvalidateActiveSession?.(account.user.id);
    return result;
  });

  app.post('/desktop-login/approve', async (req, reply) => {
    const account = await currentSession(req.headers.cookie);
    if (!account) return reply.code(401).send(unauthorized);
    const { handoffId } = z.object({ handoffId: z.string().uuid() }).strict().parse(req.body);
    await approveDesktopHandoff(db, handoffId, account, new Date(now()));
    return { ok: true };
  });

  app.get('/account/access', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    return { ...await readAccountAccess(db, user.id), passwordConfigured: await hasAccountPassword(db, user.id) };
  });

  app.route({
    method: ['PUT', 'DELETE'], url: '/account/password', bodyLimit: 2048,
    async handler(req, reply) {
      const account = await currentSession(req.headers.cookie);
      if (!account) return reply.code(401).send(unauthorized);
      const password = req.method === 'DELETE' ? null : z.object({ password: accountPasswordSchema }).strict().parse(req.body).password;
      await setAccountPassword(db, account, password, new Date(now()));
      onInvalidateActiveSession?.(account.user.id);
      return { passwordConfigured: password !== null };
    },
  });

  app.post('/account/consent', { bodyLimit: 1024 }, async (req, reply) => {
    const account = await currentSession(req.headers.cookie);
    if (!account) return reply.code(401).send(unauthorized);
    const { version } = z.object({ version: z.string().min(1).max(consentBodyVersionMax) }).strict().parse(req.body);
    return acceptAccountConsent(db, account, version, new Date(now()));
  });

  app.post('/account/revoke-sessions', { bodyLimit: 1024 }, async (req, reply) => {
    const account = await currentSession(req.headers.cookie);
    if (!account) return reply.code(401).send(unauthorized);
    await revokeAccountSessions(db, account, true, new Date(now()));
    reply.header('Set-Cookie', cookie('', config, true));
    onInvalidateActiveSession?.(account.user.id);
    return { ok: true };
  });

  void app.register(applicationRoutes, { prefix: '/applications', db, currentUser, nodeEnv: config.nodeEnv });
  void app.register(hhCabinetRoutes, {
    prefix: '/hh',
    db,
    currentUser,
    encryptionKeyRaw: config.hhSessionEncryptionKey ?? '',
    workerConfigured: Boolean(config.hhWorkerSecret && config.hhWorkerSecret !== config.nodeSecret),
    nodeEnv: config.nodeEnv,
    now,
  });

  app.get('/me', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    return user ? { user } : reply.code(401).send(unauthorized);
  });

  app.get('/meetings', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    return listCabinetMeetings(db, user.id, req.query);
  });

  app.get<{ Params: { id: string } }>('/meetings/:id', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    const result = isUuid(req.params.id) && await readCabinetMeeting(db, user.id, req.params.id);
    if (!result) throw new CoreError('not_found');
    return result;
  });

  app.get<{ Params: { id: string } }>('/meetings/:id/events', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    if (!isUuid(req.params.id)) throw new CoreError('not_found');
    const page = await readDesktopHistory(db, user.id, req.params.id, req.query);
    if (page.meeting.state === 'active' || (req.query as { cursor?: string })?.cursor) return page;
    const record = await readCabinetMeetingRecord(db, user.id, req.params.id);
    return record?.review?.source === 'test' ? { ...page, demoReview: record.review } : page;
  });

  app.get<{ Params: { id: string } }>('/meetings/:id/events/:eventId', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    const params = z.object({ id: z.string().refine(isUuid), eventId: z.string().refine(isUuid) }).parse(req.params);
    return readDesktopHistoryEvent(db, user.id, params.id, params.eventId);
  });

  app.get<{ Params: { id: string } }>('/meetings/:id/review', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    if (!isUuid(req.params.id)) throw new CoreError('not_found');
    return readEvidenceReview(
      db,
      { userId: user.id, meetingId: req.params.id },
      evidenceReviewEnabled,
      { heartbeatTtlSeconds: reviewWorkerHeartbeatTtlSeconds },
    );
  });

  app.post<{ Params: { id: string } }>('/meetings/:id/review', { bodyLimit: 1024 }, async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    if (commercialPolicy(db).mode === 'commercial') await assertAccountAccess(db, user.id, { requireConsent: true });
    if (!isUuid(req.params.id)) throw new CoreError('not_found');
    const body = req.body === undefined || req.body === null ? {} : reviewRequestBody.parse(req.body);
    const scope = { userId: user.id, meetingId: req.params.id };
    if (body.continuePartial) {
      return continueEvidenceReview(db, scope, evidenceReviewEnabled, {
        additionalChunks: body.additionalChunks,
        heartbeatTtlSeconds: reviewWorkerHeartbeatTtlSeconds,
      });
    }
    return requestEvidenceReviewV2(db, scope, evidenceReviewEnabled, {
      maxChunksBudget: body.maxChunksBudget,
      heartbeatTtlSeconds: reviewWorkerHeartbeatTtlSeconds,
    });
  });

  app.post<{ Params: { id: string } }>('/meetings/:id/review/continue', { bodyLimit: 1024 }, async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    if (commercialPolicy(db).mode === 'commercial') await assertAccountAccess(db, user.id, { requireConsent: true });
    if (!isUuid(req.params.id)) throw new CoreError('not_found');
    const body = req.body === undefined || req.body === null ? {} : continueReviewBody.parse(req.body);
    return continueEvidenceReview(db, { userId: user.id, meetingId: req.params.id }, evidenceReviewEnabled, {
      additionalChunks: body.additionalChunks,
      heartbeatTtlSeconds: reviewWorkerHeartbeatTtlSeconds,
    });
  });

  app.get<{ Params: { id: string } }>('/meetings/:id/review/chunks', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    if (!isUuid(req.params.id)) throw new CoreError('not_found');
    const { offset, limit } = chunksQuery.parse(req.query);
    return readEvidenceReviewChunks(db, { userId: user.id, meetingId: req.params.id }, { offset, limit });
  });

  app.delete<{ Params: { id: string } }>('/meetings/:id', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    if (!isUuid(req.params.id)) throw new CoreError('not_found');
    const deleted = await deleteDesktopHistory(db, user.id, req.params.id);
    onInvalidateActiveSession?.(user.id);
    return deleted;
  });

  app.get('/settings', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    const [context, rawChoices, models, defaults, latencyModels] = await Promise.all([
      getContext(db, user.id), getModelChoices(db, user.id), listCatalog(db),
      db.query<{ name: string; model_key: string }>('select name, model_key from app_defaults'),
      readModelLatency(db),
    ]);
    const nexaraCatalog = models.some((m) => m.enabled && m.kind === 'speech' && m.provider === 'nexara');
    const speechLatency = nexaraCatalog ? await readSpeechLatency(db) : undefined;
    const applicable = (kind: 'speech' | 'text' | 'vision', key: string | null | undefined): string | null =>
      models.find((model) => model.key === key && model.kind === kind && model.enabled !== false)?.key ?? null;
    const choices = { speech: applicable('speech', rawChoices.speech), text: applicable('text', rawChoices.text), vision: applicable('vision', rawChoices.vision) };
    const defaultChoices = Object.fromEntries(defaults.rows.map(({ name, model_key }) => [name,
      applicable(name === 'fast' ? 'text' : name as 'speech' | 'text' | 'vision', model_key)]));
    const unavailable = (['speech', 'text', 'vision'] as const).filter((kind) => rawChoices[kind] && !choices[kind]);
    const reconciliationNotices: ModelReconciliationNotice[] = unavailable.map((kind) => {
      const previousKey = rawChoices[kind]!;
      const entry = models.find((model) => model.key === previousKey);
      const reason: ModelReconciliationNotice['reason'] = !entry
        ? 'missing'
        : entry.kind !== kind
          ? 'wrong_kind'
          : 'disabled';
      return { kind, previousKey, fallbackKey: defaultChoices[kind] ?? null, reason };
    });
    return { context, choices,
      ...(unavailable.length ? { unavailable, reconciliationNotices } : {}),
      defaults: defaultChoices,
      models: models.filter((model) => nexaraCatalog || model.enabled).map(({ key, kind, title, provider, reasoning, fallbacks, medianFirstTokenMs, enabled, features }) => ({
      key, kind, title, provider, reasoning, enabled, features,
      fallbacks,
      ...(provider !== 'fake' && (kind === 'text' || kind === 'vision') && medianFirstTokenMs !== null
        && Number.isFinite(medianFirstTokenMs) && medianFirstTokenMs >= 0
        ? { medianFirstTokenMs } : {}),
    })),
      latency: { models: Object.fromEntries(models.flatMap(model => latencyModels[model.key]
        ? [[model.key, latencyModels[model.key]]] : [])),
        ...(speechLatency ? { speech: speechLatency } : {}),
        updatedAt: [...Object.values(latencyModels).flatMap(value => [value.ttft?.measuredAt, value.apiRtt?.measuredAt]),
          ...Object.values(speechLatency ?? {}).map((metric) => metric.measuredAt)]
          .filter((at): at is string => Boolean(at)).sort().at(-1) ?? null },
    };
  });

  app.put('/settings/context', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    const term = z.string().transform(stripNul).pipe(z.string().trim().min(1));
    const context = z.object({ text: z.string(), terms: z.array(term) }).strict().parse(req.body);
    await setActiveContext(db, user.id, context);
    return { ok: true };
  });

  const contextInput = z.object({ title: z.string(), text: z.string(), terms: z.array(z.string()) }).strict();
  app.get('/settings/contexts', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    return { contexts: await listContexts(db, user.id) };
  });
  app.post('/settings/contexts', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    return reply.code(201).send({ context: await createContext(db, user.id, contextInput.parse(req.body)) });
  });
  app.put<{ Params: { id: string } }>('/settings/contexts/:id', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    if (!isUuid(req.params.id)) throw new CoreError('not_found');
    return { context: await updateContext(db, user.id, req.params.id, contextInput.parse(req.body)) };
  });
  app.post<{ Params: { id: string } }>('/settings/contexts/:id/activate', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    if (!isUuid(req.params.id)) throw new CoreError('not_found');
    await activateContext(db, user.id, req.params.id);
    return { contexts: await listContexts(db, user.id) };
  });
  app.delete<{ Params: { id: string } }>('/settings/contexts/:id', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    if (!isUuid(req.params.id)) throw new CoreError('not_found');
    await deleteContext(db, user.id, req.params.id);
    return { ok: true };
  });

  app.put('/settings/model', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    const { kind, key } = z.object({ kind: z.enum(['speech', 'text', 'vision']), key: z.string().min(1).max(256).nullable() }).strict().parse(req.body);
    await setModel(db, user.id, kind, key);
    return { ok: true };
  });

  app.get('/documents', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    const [documents, consent, activeContext, entitlements] = await Promise.all([
      listDocuments(db, user.id),
      getSemanticConsent(db, user.id),
      getContext(db, user.id),
      readEntitlements(db, user.id, new Date(now())).catch(() => null),
    ]);
    const maxDocuments = entitlements
      ? Math.min(MAX_DOCUMENTS_PER_USER, entitlements.limits.document_count)
      : MAX_DOCUMENTS_PER_USER;
    const usedDocuments = documents.length;
    const usedFragments = documents.reduce((sum, doc) => sum + (doc.fragmentCount ?? 0), 0);
    const readyDocs = documents.filter((doc) => doc.state === 'ready');
    const readyFragments = readyDocs.reduce((sum, doc) => sum + (doc.fragmentCount ?? 0), 0);
    const readyChars = readyDocs.reduce((sum, doc) => sum + (doc.charCount ?? 0), 0);
    const semanticActive = Boolean(consent.enabled && embeddingProvider?.enabled);
    const latencyImpact = estimateRagLatencyImpact({
      contextChars: activeContext.text.length,
      readyDocuments: readyDocs.length,
      readyFragments,
      readyChars,
      semanticEnabled: semanticActive,
    });
    const limits = {
      maxDocuments,
      maxFragments: MAX_FRAGMENTS_PER_USER,
      maxFileBytes: MAX_DOCUMENT_BYTES,
      supportedFormats: [...SUPPORTED_DOCUMENT_FORMATS],
    };
    return {
      documents,
      semantic: {
        enabled: consent.enabled,
        updatedAt: consent.updatedAt?.toISOString() ?? null,
        providerEnabled: Boolean(embeddingProvider?.enabled),
        modelKey: embeddingProvider?.enabled ? embeddingProvider.modelKey : null,
      },
      limits,
      usage: {
        usedDocuments,
        maxDocuments,
        usedFragments,
        maxFragments: MAX_FRAGMENTS_PER_USER,
        maxFileBytes: MAX_DOCUMENT_BYTES,
        supportedFormats: [...SUPPORTED_DOCUMENT_FORMATS],
      },
      latencyImpact,
    };
  });

  app.get('/documents/semantic-settings', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    const consent = await getSemanticConsent(db, user.id);
    return {
      enabled: consent.enabled,
      updatedAt: consent.updatedAt?.toISOString() ?? null,
      providerEnabled: Boolean(embeddingProvider?.enabled),
      modelKey: embeddingProvider?.enabled ? embeddingProvider.modelKey : null,
    };
  });

  app.post('/documents/semantic-settings', { bodyLimit: 1024 }, async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    if (commercialPolicy(db).mode === 'commercial') await assertAccountAccess(db, user.id, { requireConsent: true });
    const { enabled, enqueueExisting } = semanticSettingsBody.parse(req.body);
    const modelKey = embeddingProvider?.enabled ? embeddingProvider.modelKey : undefined;
    const result = await setSemanticConsent(db, user.id, enabled, {
      modelKey,
      enqueueExisting: enabled ? Boolean(enqueueExisting) : false,
    });
    return {
      enabled: result.enabled,
      updatedAt: result.updatedAt.toISOString(),
      queuedDocuments: result.queuedDocuments,
      deletedVectors: result.deletedVectors,
      providerEnabled: Boolean(embeddingProvider?.enabled),
      modelKey: modelKey ?? null,
    };
  });

  app.post('/documents', { bodyLimit: MAX_DOCUMENT_BASE64 + 4096 }, async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    if (commercialPolicy(db).mode === 'commercial') await assertAccountAccess(db, user.id, { requireConsent: true });
    const { name, format, content } = z.object({
      name: z.string().transform(stripNul).pipe(z.string().trim().min(1).max(200)),
      format: z.enum(SUPPORTED_DOCUMENT_FORMATS), content: z.string().min(1).max(MAX_DOCUMENT_BASE64),
    }).strict().parse(req.body);
    return { document: await uploadDocument(db, user.id, { name, format, bytes: documentBytes(content) }) };
  });

  app.post<{ Params: { id: string } }>('/documents/:id/reindex', { bodyLimit: 512 }, async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    if (commercialPolicy(db).mode === 'commercial') await assertAccountAccess(db, user.id, { requireConsent: true });
    const { id } = req.params;
    if (!isUuid(id)) throw new CoreError('not_found');
    if (!embeddingProvider?.enabled) {
      throw new CoreError('invalid', 'Семантическая индексация не включена на сервере');
    }
    const result = await requestDocumentReindex(db, user.id, id, { modelKey: embeddingProvider.modelKey });
    return { ...result, modelKey: embeddingProvider.modelKey };
  });

  app.delete<{ Params: { id: string } }>('/documents/:id', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    const { id } = req.params;
    if (!isUuid(id) || !await deleteDocument(db, user.id, id)) throw new CoreError('not_found');
    return { ok: true };
  });

  app.post('/documents/search', { bodyLimit: 24_000 }, async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    if (commercialPolicy(db).mode === 'commercial') await assertAccountAccess(db, user.id, { requireConsent: true });
    const { query } = z.object({ query: z.string().trim().min(1).max(2_000) }).strict().parse(req.body);
    const { results, mode } = await searchCabinetDocuments(db, user.id, query, { embeddingProvider });
    return { fragments: results.map(({ text }) => text), results, mode };
  });

  app.post('/auth/logout', async (req, reply) => {
    const account = await currentSession(req.headers.cookie);
    if (account) {
      await revokeAccountSessions(db, account, false, new Date(now()));
      onInvalidateActiveSession?.(account.user.id);
    }
    reply.header('Set-Cookie', cookie('', config, true));
    return { ok: true };
  });
};
