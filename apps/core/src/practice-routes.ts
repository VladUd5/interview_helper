import type {
  FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest, RawReplyDefaultExpression,
  RawRequestDefaultExpression, RawServerDefault,
} from 'fastify';
import { CoreError } from '@ia/shared';
import { z } from 'zod';
import type { Db } from './db.js';
import {
  createGoalBody, practiceAnswerBody, practiceFinishBody, practiceLease, practiceStartBody, practiceUuid, updateGoalBody, workerIdentity,
} from './practice-contracts.js';
import { authorizePracticeLease, claimPracticeJob, finishPracticeJob } from './practice-jobs.js';
import {
  PRACTICE_HISTORY_LIMIT, answerPractice, archiveGoal, createGoal, endPracticeSession, listGoals, listPracticeSessions,
  practiceConfig, readGoal, readPracticeProgress, readPracticeSession, retryPractice, startPracticeSession, updateGoal, type PracticeConfig,
} from './practice.js';

const idParams = z.strictObject({ id: practiceUuid });
const getId = (request: FastifyRequest) => idParams.parse(request.params).id;
const paging = z.strictObject({
  cursor: z.string().regex(/^[A-Za-z0-9_-]{1,180}$/).optional(),
  limit: z.string().regex(/^\d{1,2}$/).transform(Number).pipe(z.number().int().min(1).max(PRACTICE_HISTORY_LIMIT)).optional(),
});
const filter = z.strictObject({ goalId: practiceUuid.optional() });
type PracticeApp<Logger extends FastifyBaseLogger> = FastifyInstance<
  RawServerDefault, RawRequestDefaultExpression<RawServerDefault>, RawReplyDefaultExpression<RawServerDefault>, Logger
>;
const versionBody = z.strictObject({ version: z.number().int().min(1).max(2_147_483_647) });
async function withPracticeAvailability<T>(reply: FastifyReply, run: () => Promise<T>) {
  try {
    return { session: await run() };
  } catch (error) {
    if (!(error instanceof CoreError && error.code === 'unavailable')) throw error;
    return reply.code(503).send({ error: error.code, message: error.message });
  }
}

interface PracticeRoutesOptions {
  db: Db;
  requireUser: (request: FastifyRequest) => Promise<string | undefined>;
  config?: PracticeConfig;
}
export function registerPracticeRoutes<Logger extends FastifyBaseLogger>(app: PracticeApp<Logger>,
  { db, requireUser, config = practiceConfig() }: PracticeRoutesOptions) {
  const ownerOnly = <T>(handler: (req: FastifyRequest, reply: FastifyReply, userId: string) => Promise<T>) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      const userId = await requireUser(req);
      if (!userId) return reply.code(401).send({ error: 'unauthorized', message: 'Войдите в кабинет' });
      return handler(req, reply, userId);
    };

  app.get('/goals', ownerOnly(async (req, _reply, userId) => listGoals(db, userId, paging.parse(req.query))));
  app.post('/goals', { bodyLimit: 132_000 }, ownerOnly(async (req, _reply, userId) => ({
    goal: await createGoal(db, userId, createGoalBody.parse(req.body)),
  })));
  app.get('/goals/:id', ownerOnly(async (req, _reply, userId) => ({ goal: await readGoal(db, userId, getId(req)) })));
  app.patch('/goals/:id', { bodyLimit: 132_000 }, ownerOnly(async (req, _reply, userId) => ({
    goal: await updateGoal(db, userId, getId(req), updateGoalBody.parse(req.body)),
  })));
  app.delete('/goals/:id', ownerOnly(async (req, _reply, userId) => ({ goal: await archiveGoal(db, userId, getId(req)) })));

  app.get('/practice/sessions', ownerOnly(async (req, _reply, userId) =>
    listPracticeSessions(db, userId, paging.extend(filter.shape).parse(req.query))));
  app.post('/practice/sessions', { bodyLimit: 2_048 }, ownerOnly(async (req, reply, userId) =>
    withPracticeAvailability(reply, () => startPracticeSession(db, userId, practiceStartBody.parse(req.body), config))));
  app.get('/practice/sessions/:id', ownerOnly(async (req, _reply, userId) => ({
    session: await readPracticeSession(db, userId, getId(req)),
  })));
  app.post('/practice/sessions/:id/answers', { bodyLimit: 38_000 }, ownerOnly(async (req, reply, userId) =>
    withPracticeAvailability(reply, () => answerPractice(db, userId, getId(req), practiceAnswerBody.parse(req.body), config))));
  app.post('/practice/sessions/:id/end', { bodyLimit: 1_024 }, ownerOnly(async (req, _reply, userId) => {
    z.strictObject({}).parse(req.body ?? {});
    return { session: await endPracticeSession(db, userId, getId(req)) };
  }));
  app.post('/practice/sessions/:id/retry', { bodyLimit: 1_024 }, ownerOnly(async (req, reply, userId) =>
    withPracticeAvailability(reply, () => retryPractice(db, userId, getId(req), versionBody.parse(req.body).version, config))));
  app.get('/practice/progress', ownerOnly(async (req, _reply, userId) =>
    readPracticeProgress(db, userId, filter.parse(req.query).goalId)));
}

/** Registered only inside the existing authenticated review-worker scope. */
export function registerPracticeWorkerRoutes<Logger extends FastifyBaseLogger>(app: PracticeApp<Logger>, db: Db, config = practiceConfig()) {
  app.post('/practice/claim', { bodyLimit: 2_048, logLevel: 'warn' },
    async req => claimPracticeJob(db, workerIdentity.parse(req.body), config));
  app.post('/practice/authorize', { bodyLimit: 1_024, logLevel: 'warn' },
    async req => authorizePracticeLease(db, practiceLease.parse(req.body), config));
  app.post('/practice/finish', { bodyLimit: 28_000, logLevel: 'warn' },
    async req => finishPracticeJob(db, practiceFinishBody.parse(req.body), config));
}
