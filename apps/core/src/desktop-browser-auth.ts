import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { CoreError } from '@ia/shared';
import type { createSigner } from './auth/tokens.js';
import type { CoreConfig } from './config.js';
import type { Db } from './db.js';
import { isUuid } from './ids.js';

type Signer = Awaited<ReturnType<typeof createSigner>>;

export const DESKTOP_BROWSER_AUTH_PREFIX = '/desktop/v1/auth/browser';
const HANDOFF_TTL_SEC = 300;
const BASE64URL_RE = /^[A-Za-z0-9_-]{43,128}$/;

const startBody = z.object({
  codeChallenge: z.string().regex(BASE64URL_RE),
}).strict();

const pollBody = z.object({
  handoffId: z.string().refine(isUuid, 'Invalid handoffId'),
  codeVerifier: z.string().regex(BASE64URL_RE),
}).strict();

function sha256Base64Url(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('base64url');
}

function challengesMatch(verifier: string, expectedChallenge: string): boolean {
  const actual = Buffer.from(sha256Base64Url(verifier), 'utf8');
  const expected = Buffer.from(expectedChallenge, 'utf8');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export async function approveDesktopHandoff(db: Db, handoffId: string, userId: string): Promise<void> {
  if (!isUuid(handoffId)) throw new CoreError('invalid', 'Некорректный идентификатор входа');
  const { rowCount } = await db.query(
    `update desktop_auth_handoffs
     set status = 'approved', user_id = $2, approved_at = now()
     where id = $1 and status = 'pending' and expires_at > now()`,
    [handoffId, userId],
  );
  if (!rowCount) {
    throw new CoreError('not_found', 'Запрос на вход истёк или уже использован. Запросите вход в приложении заново.');
  }
}

export interface DesktopBrowserAuthOptions {
  db: Db;
  signer: Signer;
  config: CoreConfig;
}

export const desktopBrowserAuthPlugin: FastifyPluginAsync<DesktopBrowserAuthOptions> = async (app, { db, signer, config }) => {
  app.addHook('onRequest', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
  });

  app.post('/start', { bodyLimit: 1024 }, async (req) => {
    const { codeChallenge } = startBody.parse(req.body);
    const id = randomUUID();
    await db.query(`delete from desktop_auth_handoffs where expires_at < now() - interval '1 hour'`);
    await db.query(
      `insert into desktop_auth_handoffs (id, code_challenge, status, expires_at)
       values ($1, $2, 'pending', now() + make_interval(secs => $3))`,
      [id, codeChallenge, HANDOFF_TTL_SEC],
    );
    return { handoffId: id, expiresInSec: HANDOFF_TTL_SEC };
  });

  app.post('/poll', { bodyLimit: 1024 }, async (req, reply) => {
    const { handoffId, codeVerifier } = pollBody.parse(req.body);
    const { rows: [row] } = await db.query<{
      id: string;
      code_challenge: string;
      status: 'pending' | 'approved' | 'consumed';
      user_id: string | null;
      expired: boolean;
    }>(
      `select id, code_challenge, status, user_id, (expires_at <= now()) as expired
       from desktop_auth_handoffs where id = $1`,
      [handoffId],
    );

    if (!row || !challengesMatch(codeVerifier, row.code_challenge)) {
      return reply.code(404).send({ error: 'invalid', message: 'Запрос на вход не найден' });
    }
    if (row.status === 'consumed' || row.expired) {
      return reply.code(410).send({ error: 'expired', message: 'Срок входа через браузер истёк' });
    }
    if (row.status === 'pending' || !row.user_id) {
      return { status: 'pending' as const };
    }

    const { rows: [consumed] } = await db.query<{ user_id: string }>(
      `update desktop_auth_handoffs
       set status = 'consumed', consumed_at = now()
       where id = $1 and status = 'approved' and expires_at > now()
       returning user_id`,
      [handoffId],
    );
    if (!consumed) {
      return reply.code(410).send({ error: 'expired', message: 'Срок входа через браузер истёк' });
    }

    const { rows: [user] } = await db.query<{ id: string; email: string; role: 'user' | 'admin'; created_at: Date; allowed: boolean }>(
      `select u.id, u.email, u.role, u.created_at, (a.email is not null) as allowed
       from users u
       left join allowed_emails a on a.email = u.email
       where u.id = $1`,
      [consumed.user_id],
    );
    if (!user) return reply.code(401).send({ error: 'unauthorized', message: 'Войдите в приложение' });
    if (!user.allowed) return reply.code(403).send({ error: 'forbidden', message: 'Нет доступа' });

    const token = await signer.sign({ id: user.id, email: user.email, role: user.role, createdAt: user.created_at.toISOString() });
    const expiresAt = Date.now() + config.tokenTtlMs;
    return {
      status: 'approved' as const,
      token,
      expiresAt,
      user: { id: user.id, email: user.email },
    };
  });
};
