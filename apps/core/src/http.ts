import { createHash, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyReply } from 'fastify';
import type { Logger } from 'pino';
import { z } from 'zod';
import { CoreError, meetingEventSchema, type CoreErrorCode, type UserDto } from '@ia/shared';
import type { Db } from './db.js';
import type { CoreConfig } from './config.js';
import type { Mailer } from './auth/mailer.js';
import { confirmCode, requestCode } from './auth/codes.js';
import { listCatalog } from './catalog.js';
import { clearContext, getContext, setContextText } from './contexts.js';
import { getLanguage, setLanguage } from './settings.js';
import { closeMeeting, openMeeting, resumeMeeting } from './meetings.js';
import { ingestEvents } from './events.js';
import { addSamples } from './latency.js';
import { saveFile } from './files.js';
import { isUuid } from './ids.js';

const STATUS: Partial<Record<CoreErrorCode, number>> = {
  not_allowed: 403, access_denied: 403, code_already_sent: 409, not_resumable: 409,
  invalid_code: 400, invalid: 400, not_found: 404,
};

const FILE_BODY_LIMIT = 11 * 1024 * 1024;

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

  app.addContentTypeParser(/^image\//, { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, req, reply: FastifyReply) => {
    if (err instanceof CoreError) {
      const status = STATUS[err.code];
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

  app.get('/healthz', async (_req, reply) => {
    try {
      await db.query('select 1');
      return { ok: true };
    } catch {
      return reply.code(503).send({ ok: false });
    }
  });

  const secret = digest(config.nodeSecret);
  void app.register(async (r) => {
    r.addHook('onRequest', async (req, reply) => {
      const given = req.headers['x-node-secret'];
      const ok = config.nodeSecret !== '' && typeof given === 'string' && timingSafeEqual(digest(given), secret);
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
      return openMeeting(db, { ...b, now: new Date() });
    });
    r.get('/meetings/:id/resume', async (req) => resumeMeeting(db, z.object({ id: z.string() }).parse(req.params).id, new Date()));
    r.post('/meetings/:id/close', async (req) => {
      const { id } = z.object({ id: z.string() }).parse(req.params);
      await closeMeeting(db, id, z.object({ reason: z.enum(['user', 'node']) }).parse(req.body).reason, new Date());
      return { ok: true };
    });

    r.post('/events', async (req) => {
      const { events } = z.object({ events: z.array(meetingEventSchema) }).parse(req.body);
      return ingestEvents(db, events, new Date());
    });
    r.post('/latency', async (req) => {
      await addSamples(db, 'probe', samples.parse(req.body).samples);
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
