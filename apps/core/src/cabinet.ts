import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { CoreError, verifyToken, type UserDto } from '@ia/shared';
import type { Db } from './db.js';
import type { CoreConfig } from './config.js';
import type { Mailer } from './auth/mailer.js';
import { confirmCode, normalizeEmail, requestCode } from './auth/codes.js';
import { isUuid } from './ids.js';
import { listCabinetMeetings, readCabinetMeeting, readCabinetMeetingRecord } from './cabinet-meetings.js';
import { activateContext, createContext, deleteContext, getContext, listContexts, setActiveContext, updateContext } from './contexts.js';
import { getModelChoices, setModel } from './settings.js';
import { readModelLatency, readSpeechLatency } from './latency.js';
import { listCatalog } from './catalog.js';
import { stripNul } from './nul.js';
import { deleteDocument, documentBytes, findDocumentSearchResults, listDocuments, MAX_DOCUMENT_BASE64, uploadDocument } from './documents.js';

import { applicationRoutes } from './applications/routes.js';
import { deleteDesktopHistory, readDesktopHistory, readDesktopHistoryEvent } from './desktop-account.js';
import { readEvidenceReview, requestEvidenceReview } from './evidence-review-jobs.js';

export const CABINET_PREFIX = '/cabinet/api';
const COOKIE_NAME = 'cabinet_session';
const email = z.string().trim().max(320).email();
const login = z.object({ email }).strict();
const confirmation = z.object({ email, code: z.string().trim().regex(/^\d{6}$/) }).strict();

interface CabinetOptions {
  db: Db;
  signer: { sign(user: UserDto): Promise<string>; jwks(): { keys: object[] } };
  mailer: Mailer;
  config: CoreConfig;
  evidenceReviewEnabled: boolean;
}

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

export const cabinetPlugin: FastifyPluginAsync<CabinetOptions> = async (app, { db, signer, mailer, config, evidenceReviewEnabled }) => {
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
    const addr = normalizeEmail(raw);
    const { code } = await requestCode(db, addr, new Date(), config.devFixedCode);
    await mailer.sendCode(addr, code);
    return { ok: true };
  });

  app.post('/auth/confirm', async (req, reply) => {
    const { email: addr, code } = confirmation.parse(req.body);
    const user = await confirmCode(db, addr, code, new Date());
    reply.header('Set-Cookie', cookie(await signer.sign(user), config));
    return { user };
  });

  const currentUser = async (cookieHeader: string | undefined): Promise<UserDto | undefined> => {
    const token = sessionToken(cookieHeader);
    if (!token) return;
    let userId: string;
    try {
      userId = (await verifyToken(signer.jwks(), token)).userId;
    } catch {
      return;
    }
    if (!isUuid(userId)) return;
    // Read the current profile, not stale token claims; never create a user while reading.
    const { rows } = await db.query<{ id: string; email: string; role: UserDto['role']; created_at: Date }>(
      `select u.id, u.email, u.role, u.created_at from users u
       join allowed_emails a on a.email = u.email where u.id = $1`, [userId]);
    const user = rows[0];
    if (user) return { id: user.id, email: user.email, role: user.role, createdAt: user.created_at.toISOString() };
  };
  const unauthorized = { error: 'unauthorized', message: 'Войдите в кабинет' };

  void app.register(applicationRoutes, { prefix: '/applications', db, currentUser });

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
    return readEvidenceReview(db, { userId: user.id, meetingId: req.params.id }, evidenceReviewEnabled);
  });

  app.post<{ Params: { id: string } }>('/meetings/:id/review', { bodyLimit: 1024 }, async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    if (!isUuid(req.params.id)) throw new CoreError('not_found');
    return requestEvidenceReview(db, { userId: user.id, meetingId: req.params.id }, evidenceReviewEnabled);
  });

  app.delete<{ Params: { id: string } }>('/meetings/:id', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    if (!isUuid(req.params.id)) throw new CoreError('not_found');
    return deleteDesktopHistory(db, user.id, req.params.id);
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
    return { context, choices,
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
    return { documents: await listDocuments(db, user.id) };
  });

  app.post('/documents', { bodyLimit: MAX_DOCUMENT_BASE64 + 4096 }, async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    const { name, format, content } = z.object({
      name: z.string().transform(stripNul).pipe(z.string().trim().min(1).max(200)),
      format: z.enum(['txt', 'md', 'pdf']), content: z.string().min(1).max(MAX_DOCUMENT_BASE64),
    }).strict().parse(req.body);
    return { document: await uploadDocument(db, user.id, { name, format, bytes: documentBytes(content) }) };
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
    const { query } = z.object({ query: z.string().trim().min(1).max(2_000) }).strict().parse(req.body);
    const results = await findDocumentSearchResults(db, user.id, query);
    return { fragments: results.map(({ text }) => text), results };
  });

  app.post('/auth/logout', async (_req, reply) => {
    // Client-side logout only: a copied token remains valid until its expiry.
    reply.header('Set-Cookie', cookie('', config, true));
    return { ok: true };
  });
};
