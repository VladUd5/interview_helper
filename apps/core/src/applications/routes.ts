import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { CoreError, type UserDto } from '@ia/shared';
import type { Db } from '../db.js';
import { isUuid } from '../ids.js';
import { demoVacancy, searchDemoVacancies } from './adapters/catalog.js';
import {
  ApplicationError, cancel, confirm, createDraft, editDraft, listAccounts, listApplications, readAccount, readApplication,
} from './store.js';

interface Options {
  db: Db;
  currentUser(cookie: string | undefined): Promise<UserDto | undefined>;
  demoEnabled?: boolean;
  nodeEnv?: string;
}

export const DEMO_APPLICATIONS_ENV = 'ENABLE_DEMO_APPLICATIONS';
export const APPLICATION_MODE_HEADER = 'x-application-mode';
export const DEMO_APPLICATION_MODE = 'demo-simulated';

export function isDemoApplicationsAllowed(
  options: { demoEnabled?: boolean; nodeEnv?: string } = {},
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const nodeEnv = (options.nodeEnv ?? env.NODE_ENV)?.trim() || 'development';
  if (nodeEnv === 'production') return false;
  if (typeof options.demoEnabled === 'boolean') return options.demoEnabled;
  if (env[DEMO_APPLICATIONS_ENV] !== undefined) {
    return env[DEMO_APPLICATIONS_ENV].trim().toLowerCase() === 'true';
  }
  return true;
}

const owner = Symbol('applicationOwner');
const ownerOf = (req: FastifyRequest) => req.getDecorator<string>(owner);
const uuid = z.string().refine(isUuid).transform((id) => id.toLowerCase());
const version = z.number().int().min(1).max(2_147_483_647);
const letter = z.string().max(10_000).refine((text) => !text.includes('\0'));
const draft = z.object({ accountId: uuid, vacancyId: z.string().regex(/^[a-z0-9-]{1,64}$/), resumeId: uuid, letter }).strict();
const edit = z.object({ version, resumeId: uuid, letter }).strict();
const confirmation = z.object({ version }).strict();
const key = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
const pageQuery = z.object({
  cursor: z.string().regex(/^[A-Za-z0-9_-]{1,160}$/).optional(),
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.number().min(1).max(100)).optional(),
}).strict();
const cursorSchema = z.tuple([z.iso.datetime({ precision: 6 }), uuid]);
const search = z.object({ q: z.string().max(200).optional() }).strict();

function decodeCursor(encoded: string) {
  try {
    return cursorSchema.parse(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')));
  } catch {
    throw new CoreError('invalid', 'Неверный курсор');
  }
}

function resourceId(id: string) {
  if (!isUuid(id)) throw new ApplicationError('not_found');
  return id.toLowerCase();
}

const messages = {
  not_found: 'Не найдено',
  version_conflict: 'Черновик изменился. Проверьте новый предпросмотр.',
  state_conflict: 'Действие уже недоступно в текущем состоянии.',
  key_conflict: 'Ключ подтверждения уже использован с другим запросом.',
};
const draftOptions = { bodyLimit: 64_000 };

export const applicationRoutes: FastifyPluginAsync<Options> = async (app, { db, currentUser, demoEnabled, nodeEnv }) => {
  app.decorateRequest(owner, '');
  app.addHook('onRequest', async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send({ error: 'unauthorized', message: 'Войдите в кабинет' });
    if (!isDemoApplicationsAllowed({ demoEnabled, nodeEnv })) {
      return reply.code(403).send({
        error: 'demo_disabled',
        message: 'Демо-площадка откликов отключена в рабочем режиме. Для ручных откликов на hh.ru используйте расширение браузера.',
        simulated: true,
      });
    }
    reply.header(APPLICATION_MODE_HEADER, DEMO_APPLICATION_MODE);
    req.setDecorator(owner, user.id);
  });

  app.setErrorHandler((error, _req, reply) => {
    if (!(error instanceof ApplicationError)) throw error;
    return reply.code(error.code === 'not_found' ? 404 : 409).send({
      error: error.code, message: messages[error.code], ...(error.status ? { status: error.status } : {}),
    });
  });

  app.get('/accounts', async (req) => ({
    accounts: (await listAccounts(db, ownerOf(req))).map((account) => ({ ...account, simulated: true })),
    simulated: true,
  }));

  app.get<{ Params: { accountId: string } }>('/accounts/:accountId/resumes', async (req) => {
    const { resumes } = await readAccount(db, ownerOf(req), resourceId(req.params.accountId));
    return { resumes, simulated: true };
  });

  app.get<{ Params: { accountId: string } }>('/accounts/:accountId/vacancies', async (req) => {
    await readAccount(db, ownerOf(req), resourceId(req.params.accountId));
    const { q = '' } = search.parse(req.query);
    return { vacancies: searchDemoVacancies(q).map((vacancy) => ({ ...vacancy, simulated: true })), simulated: true };
  });

  app.post('/drafts', draftOptions, async (req, reply) => {
    const { vacancyId, ...data } = draft.parse(req.body);
    const vacancy = demoVacancy(vacancyId);
    if (!vacancy) throw new ApplicationError('not_found');
    const { application, created } = await createDraft(db, ownerOf(req), { ...data, vacancy });
    return reply.code(created ? 201 : 200).send({ ...application, simulated: true });
  });

  app.patch<{ Params: { id: string } }>('/:id', draftOptions, async (req) => {
    const data = edit.parse(req.body);
    const updated = await editDraft(db, ownerOf(req), resourceId(req.params.id), data.version, data.resumeId, data.letter);
    return { ...updated, simulated: true };
  });

  app.post<{ Params: { id: string } }>('/:id/confirm', { bodyLimit: 1_024 }, async (req, reply) => {
    const id = await confirm(db, ownerOf(req), resourceId(req.params.id), confirmation.parse(req.body).version,
      key.parse(req.headers['idempotency-key']));
    const statusUrl = `/cabinet/api/applications/${id}`;
    return reply.code(202).header('Location', statusUrl).send({ id, statusUrl, simulated: true });
  });

  app.post<{ Params: { id: string } }>('/:id/cancel', { bodyLimit: 1_024 }, async (req) => ({
    ...(await cancel(db, ownerOf(req), resourceId(req.params.id))),
    simulated: true,
  }));

  app.get('/', async (req) => {
    const { limit = 20, cursor } = pageQuery.parse(req.query);
    const page = await listApplications(db, ownerOf(req), limit, cursor ? decodeCursor(cursor) : undefined);
    return {
      items: page.items.map((item) => ({ ...item, simulated: true })),
      nextCursor: page.nextCursor,
    };
  });

  app.get<{ Params: { id: string } }>('/:id', async (req) => {
    const result = await readApplication(db, ownerOf(req), resourceId(req.params.id));
    if (!result) throw new ApplicationError('not_found');
    return { ...result, simulated: true };
  });
};
