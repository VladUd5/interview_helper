import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { CoreError, verifyToken, type UserDto } from '@ia/shared';
import type { Db } from './db.js';
import type { CoreConfig } from './config.js';
import type { Mailer } from './auth/mailer.js';
import { confirmCode, normalizeEmail, requestCode } from './auth/codes.js';
import { isUuid } from './ids.js';
import { listCabinetMeetings, readCabinetMeeting } from './cabinet-meetings.js';
import { getContext, setActiveContext } from './contexts.js';
import { getModelChoices, setModel } from './settings.js';
import { listCatalog } from './catalog.js';
import { stripNul } from './nul.js';
import { deleteDocument, documentBytes, findDocumentFragments, listDocuments, MAX_DOCUMENT_BASE64, uploadDocument } from './documents.js';

import { applicationRoutes } from './applications/routes.js';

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

export const cabinetPlugin: FastifyPluginAsync<CabinetOptions> = async (app, { db, signer, mailer, config }) => {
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

  app.get('/settings', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    const [context, choices, models] = await Promise.all([
      getContext(db, user.id), getModelChoices(db, user.id), listCatalog(db, { enabledOnly: true }),
    ]);
    return { context, choices, models: models.map(({ key, kind, title }) => ({ key, kind, title })) };
  });

  app.put('/settings/context', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    const term = z.string().transform(stripNul).pipe(z.string().trim().min(1));
    const context = z.object({ text: z.string(), terms: z.array(term) }).strict().parse(req.body);
    await setActiveContext(db, user.id, context);
    return { ok: true };
  });

  app.put('/settings/model', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    const { kind, key } = z.object({ kind: z.enum(['speech', 'text', 'vision']), key: z.string().min(1).max(256) }).strict().parse(req.body);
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
    return { fragments: await findDocumentFragments(db, user.id, query) };
  });

  app.post('/auth/logout', async (_req, reply) => {
    // Client-side logout only: a copied token remains valid until its expiry.
    reply.header('Set-Cookie', cookie('', config, true));
    return { ok: true };
  });
};
