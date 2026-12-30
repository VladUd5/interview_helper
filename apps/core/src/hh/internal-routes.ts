import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db.js';
import { isUuid } from '../ids.js';
import { MAX_STORAGE_STATE_BYTES, parseHhEncryptionKey } from './crypto.js';
import {
  claimNextHhJob,
  completeHhJob,
  failHhJob,
  heartbeatHhJob,
  pauseHhJobForUserAction,
  recordHhAction,
} from './store.js';

export interface HhInternalWorkerRoutesOptions {
  db: Db;
  workerSecret: string;
  nodeSecret: string;
  encryptionKeyRaw: string;
  nodeEnv: string;
  now?: () => number;
}

const uuid = z.string().refine(isUuid, 'must be a uuid');
const workerIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/);

const claimBodySchema = z.object({
  workerId: workerIdSchema,
}).strict();

const heartbeatBodySchema = z.object({
  jobId: uuid,
  leaseToken: uuid,
  workerId: workerIdSchema,
}).strict();

const recordActionBodySchema = z.object({
  jobId: uuid,
  leaseToken: uuid,
  actionKind: z.enum(['resume_create', 'resume_update', 'resume_sync', 'vacancy_apply', 'chat_reply']),
  status: z.enum(['completed', 'skipped', 'failed']),
  resumeId: z.string().max(128).nullable().optional(),
  vacancyId: z.string().max(64).nullable().optional(),
  negotiationId: z.string().max(128).nullable().optional(),
  lastMessageHash: z.string().max(128).nullable().optional(),
  targetTitle: z.string().max(300).nullable().optional(),
  companyName: z.string().max(300).nullable().optional(),
  targetUrl: z.string().max(500).nullable().optional(),
  summary: z.string().max(1000).nullable().optional(),
}).strict();

const pauseUserActionBodySchema = z.object({
  jobId: uuid,
  leaseToken: uuid,
  reason: z.enum(['captcha_required', 'login_required', 'two_factor_required']),
  message: z.string().min(1).max(500),
  targetUrl: z.string().max(500).nullable().optional(),
}).strict();

const completeBodySchema = z.object({
  jobId: uuid,
  leaseToken: uuid,
  storageState: z.unknown().optional(),
}).strict();

const failBodySchema = z.object({
  jobId: uuid,
  leaseToken: uuid,
  errorCode: z.string().min(1).max(64).regex(/^[a-z0-9_.-]+$/i),
  errorMessage: z.string().min(1).max(500),
}).strict();

const digest = (s: string): Buffer => createHash('sha256').update(s).digest();

export const hhInternalWorkerRoutes: FastifyPluginAsync<HhInternalWorkerRoutesOptions> = async (
  worker,
  { db, workerSecret, nodeSecret, encryptionKeyRaw, nodeEnv, now = Date.now },
) => {
  const secretDigest = workerSecret && workerSecret !== nodeSecret ? digest(workerSecret) : null;
  const encryptionKey = (() => {
    try {
      return parseHhEncryptionKey(encryptionKeyRaw);
    } catch {
      return null;
    }
  })();
  const allowLoopback = nodeEnv !== 'production';

  worker.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const given = req.headers['x-hh-worker-secret'];
    if (!secretDigest || typeof given !== 'string' || !timingSafeEqual(digest(given), secretDigest)) {
      return reply.code(401).send({ error: 'unauthorized', message: 'Нет доступа' });
    }
  });

  worker.post('/claim', { bodyLimit: 2048, logLevel: 'warn' }, async (req) => {
    const input = claimBodySchema.parse(req.body ?? {});
    const job = await claimNextHhJob(db, input.workerId, encryptionKey, {
      allowLoopback,
      now: new Date(now()),
    });
    return { job };
  });

  worker.post('/heartbeat', { bodyLimit: 2048, logLevel: 'warn' }, async (req) => {
    const input = heartbeatBodySchema.parse(req.body);
    return heartbeatHhJob(db, input, { now: new Date(now()) });
  });

  worker.post('/record-action', { bodyLimit: 16_384, logLevel: 'warn' }, async (req) => {
    const input = recordActionBodySchema.parse(req.body);
    return recordHhAction(db, input, { now: new Date(now()) });
  });

  worker.post('/pause-user-action', { bodyLimit: 4096, logLevel: 'warn' }, async (req) => {
    const input = pauseUserActionBodySchema.parse(req.body);
    return pauseHhJobForUserAction(db, input, new Date(now()));
  });

  worker.post('/complete', { bodyLimit: MAX_STORAGE_STATE_BYTES + 16_384, logLevel: 'warn' }, async (req) => {
    const input = completeBodySchema.parse(req.body);
    return completeHhJob(db, input, {
      encryptionKey,
      allowLoopback,
      now: new Date(now()),
    });
  });

  worker.post('/fail', { bodyLimit: 4096, logLevel: 'warn' }, async (req) => {
    const input = failBodySchema.parse(req.body);
    return failHhJob(db, input, new Date(now()));
  });
};
