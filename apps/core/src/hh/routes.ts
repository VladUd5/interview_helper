import type { FastifyPluginAsync } from 'fastify';
import type { UserDto } from '@ia/shared';
import { z } from 'zod';
import { assertAccountAccess } from '../account-access.js';
import { commercialPolicy } from '../commercial-policy.js';
import type { Db } from '../db.js';
import { MAX_STORAGE_STATE_BYTES, parseHhEncryptionKey } from './crypto.js';
import {
  HhAutomationError,
  deleteHhSession,
  enqueueHhJob,
  getHhCabinetState,
  resumeHhAfterUserAction,
  saveHhAutopilotSettings,
  saveHhSession,
  stopHhAutopilot,
} from './store.js';

export interface HhCabinetRoutesOptions {
  db: Db;
  currentUser: (cookieHeader: string | undefined) => Promise<UserDto | undefined>;
  encryptionKeyRaw: string;
  workerConfigured: boolean;
  nodeEnv: string;
  now?: () => number;
}

const sessionUploadBodySchema = z.object({
  storageState: z.unknown(),
}).strict();

const settingsBodySchema = z.object({
  autopilotEnabled: z.boolean(),
  targetRole: z.string().max(200),
  searchQuery: z.string().max(300),
  desiredSalary: z.number().int().min(0).max(100_000_000).nullable(),
  profileText: z.string().max(20_000),
  excludedTerms: z.array(z.string().max(120)).max(50),
  dailyApplyLimit: z.number().int().min(1).max(100),
  dailyChatReplyLimit: z.number().int().min(1).max(100),
  dailyResumeLimit: z.number().int().min(1).max(20),
}).strict();

const runJobBodySchema = z.object({
  jobType: z.enum(['resume_sync', 'vacancy_apply', 'chat_reply', 'full_cycle']),
}).strict();

const unauthorized = { error: 'unauthorized', message: 'Войдите в кабинет' };

export const hhCabinetRoutes: FastifyPluginAsync<HhCabinetRoutesOptions> = async (
  app,
  { db, currentUser, encryptionKeyRaw, workerConfigured, nodeEnv, now = Date.now },
) => {
  const encryptionKey = (() => {
    try {
      return parseHhEncryptionKey(encryptionKeyRaw);
    } catch {
      return null;
    }
  })();
  const encryptionConfigured = encryptionKey !== null;
  const allowLoopback = nodeEnv !== 'production';

  app.setErrorHandler((error, _req, reply) => {
    if (!(error instanceof HhAutomationError)) throw error;
    return reply.code(error.code === 'unavailable' ? 503 : 409).send({
      error: error.code,
      message: error.message,
    });
  });

  const requireConsentIfCommercial = async (userId: string) => {
    if (commercialPolicy(db).mode === 'commercial') {
      await assertAccountAccess(db, userId, { requireConsent: true });
    }
  };

  app.get('/state', { logLevel: 'warn' }, async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    return getHhCabinetState(db, user.id, {
      encryptionConfigured,
      workerConfigured,
      now: new Date(now()),
    });
  });

  app.put('/session', { bodyLimit: MAX_STORAGE_STATE_BYTES + 16_384, logLevel: 'warn' }, async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    await requireConsentIfCommercial(user.id);
    const body = sessionUploadBodySchema.parse(req.body);
    const session = await saveHhSession(db, user.id, body.storageState, encryptionKey, {
      allowLoopback,
      now: new Date(now()),
    });
    return { session };
  });

  app.delete('/session', { logLevel: 'warn' }, async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    await deleteHhSession(db, user.id, new Date(now()));
    return { ok: true };
  });

  app.put('/settings', { bodyLimit: 64_000, logLevel: 'warn' }, async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    await requireConsentIfCommercial(user.id);
    const input = settingsBodySchema.parse(req.body);
    const settings = await saveHhAutopilotSettings(db, user.id, input, new Date(now()));
    return { settings };
  });

  app.post('/run', { bodyLimit: 1024, logLevel: 'warn' }, async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    await requireConsentIfCommercial(user.id);
    const { jobType } = runJobBodySchema.parse(req.body);
    const job = await enqueueHhJob(db, user.id, jobType, {
      encryptionConfigured,
      now: new Date(now()),
    });
    return { job };
  });

  app.post('/stop', { bodyLimit: 1024, logLevel: 'warn' }, async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    await stopHhAutopilot(db, user.id, new Date(now()));
    return { ok: true };
  });

  app.post('/resume', { bodyLimit: 1024, logLevel: 'warn' }, async (req, reply) => {
    const user = await currentUser(req.headers.cookie);
    if (!user) return reply.code(401).send(unauthorized);
    await requireConsentIfCommercial(user.id);
    const job = await resumeHhAfterUserAction(db, user.id, {
      encryptionConfigured,
      now: new Date(now()),
    });
    return { job };
  });
};
