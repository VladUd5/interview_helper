import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { CoreError } from '@ia/shared';
import {
  assertAccountAccess, assertAccountSession, inAccountTransaction, issueAccountSession,
  type AccountSigner, type AuthenticatedAccount,
} from './account-access.js';
import type { CoreConfig } from './config.js';
import type { Db } from './db.js';
import { isUuid } from './ids.js';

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

export async function approveDesktopHandoff(db: Db, handoffId: string, account: AuthenticatedAccount, now: Date): Promise<void> {
  if (!isUuid(handoffId)) throw new CoreError('invalid', 'Некорректный идентификатор входа');
  await inAccountTransaction(db, async (client) => {
    await assertAccountAccess(db, account.user.id, { client, lock: true });
    await assertAccountSession(db, client, account, now);
    const { rowCount } = await client.query(
      `update desktop_auth_handoffs
       set status = 'approved', user_id = $2, approved_at = now()
       where id = $1 and status = 'pending' and expires_at > now()`,
      [handoffId, account.user.id],
    );
    if (!rowCount) {
      throw new CoreError('not_found', 'Запрос на вход истёк или уже использован. Запросите вход в приложении заново.');
    }
  });
}

export interface DesktopBrowserAuthOptions {
  db: Db;
  signer: AccountSigner;
  now?: () => number;
  config: CoreConfig;
}

export const desktopBrowserAuthPlugin: FastifyPluginAsync<DesktopBrowserAuthOptions> = async (app, { db, signer, config, now = Date.now }) => {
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

    const userId = row.user_id;
    const exchanged = await inAccountTransaction(db, async (client) => {
      const user = await assertAccountAccess(db, userId, { client, lock: true });
      const consumed = await client.query(
        `update desktop_auth_handoffs
         set status = 'consumed', consumed_at = now()
         where id = $1 and user_id = $2 and status = 'approved' and expires_at > now()`,
        [handoffId, userId],
      );
      if (!consumed.rowCount) return;
      const at = now();
      const token = await issueAccountSession(db, client, signer, user, new Date(at), config.tokenTtlMs, false);
      return { status: 'approved' as const, token, expiresAt: at + config.tokenTtlMs,
        user: { id: user.id, email: user.email } };
    });
    return exchanged ?? reply.code(410).send({ error: 'expired', message: 'Срок входа через браузер истёк' });
  });
};
