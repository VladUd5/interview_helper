import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { CoreError } from '@ia/shared';
import {
  assertAccountAccess, assertAccountSession, inAccountTransaction, issueAccountSession,
  type AccountSigner, type AuthenticatedAccount,
} from './account-access.js';
import { commercialPolicy } from './commercial-policy.js';
import type { CoreConfig } from './config.js';
import type { Db } from './db.js';
import { commercialAuthIp, countAuthAttempt, normalizeEmail } from './auth/codes.js';

// Use a fixed KDF policy for this credential version and a bounded per-process
// concurrency, independent of public request queueing and of thread-pool size.
const KDF_OPTIONS = { N: 2 ** 16, r: 8, p: 1, maxmem: 72 * 1024 * 1024 };
const KEY_BYTES = 32;
const SALT_BYTES = 16;
const MAX_PARALLEL_KDF = 3;
const PASSWORD_MAX_LENGTH = 128;
const dummySalt = randomBytes(SALT_BYTES);
const dummyHash = randomBytes(KEY_BYTES);
let activeKdf = 0;

export const accountPasswordSchema = z.string().min(12).max(PASSWORD_MAX_LENGTH);

function passwordKey(password: string, salt: Buffer): Promise<Buffer> {
  if (activeKdf >= MAX_PARALLEL_KDF) throw new CoreError('unavailable');
  return new Promise((resolve, reject) => {
    activeKdf += 1;
    scrypt(password, salt, KEY_BYTES, KDF_OPTIONS, (error, key) => {
      activeKdf -= 1;
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export async function hasAccountPassword(db: Db, userId: string): Promise<boolean> {
  return Boolean((await db.query('select 1 from account_credentials where user_id = $1', [userId])).rowCount);
}

export async function setAccountPassword(
  db: Db, account: AuthenticatedAccount, password: string | null, now = new Date(),
): Promise<void> {
  const mode = commercialPolicy(db).mode;
  await assertAccountSession(db, db, account, now, true);
  const salt = randomBytes(SALT_BYTES);
  const hash = password === null ? null : await passwordKey(accountPasswordSchema.parse(password), salt);
  await inAccountTransaction(db, async (client) => {
    const userId = account.user.id;
    await assertAccountAccess(db, userId, { client, lock: true });
    await assertAccountSession(db, client, account, now, true);
    if (hash) {
      if (mode === 'beta') {
        await client.query(
          `insert into account_access (user_id, state, verified_at, created_at, updated_at)
           values ($1, 'active', $2, $2, $2) on conflict (user_id) do nothing`,
          [userId, now],
        );
      }
      await client.query(
        `insert into account_credentials (user_id, salt, password_hash, updated_at)
         values ($1, $2, $3, $4) on conflict (user_id)
         do update set salt = excluded.salt, password_hash = excluded.password_hash, updated_at = excluded.updated_at`,
        [userId, salt, hash, now],
      );
    } else {
      await client.query('delete from account_credentials where user_id = $1', [userId]);
    }
    await client.query(
      'update account_sessions set revoked_at = $2 where user_id = $1 and id <> $3 and revoked_at is null',
      [userId, now, account.sessionId],
    );
    await client.query("delete from desktop_auth_handoffs where user_id = $1 and status = 'approved'", [userId]);
  });
}

interface DesktopPasswordOptions {
  db: Db;
  signer: AccountSigner;
  config: CoreConfig;
  now?: () => number;
}

const loginBody = z.object({
  email: z.string().trim().max(320).email(),
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
}).strict();

export const desktopPasswordPlugin: FastifyPluginAsync<DesktopPasswordOptions> = async (
  app, { db, signer, config, now = Date.now },
) => {
  app.post('/password', { bodyLimit: 2048 }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const mode = commercialPolicy(db).mode;
    const { email, password } = loginBody.parse(req.body);
    const addr = normalizeEmail(email);
    const invalid = () => reply.code(401).send({ error: 'invalid_credentials', message: 'Неверная почта или пароль' });
    const ip = commercialAuthIp(req.ip, req.headers['x-forwarded-for']);
    if (!(await countAuthAttempt(db, 'password', addr, ip, new Date(now())))) return invalid();
    const credentialSql = mode === 'commercial'
      ? `select u.id, c.salt, c.password_hash from users u
         join account_access a on a.user_id = u.id join account_credentials c on c.user_id = u.id
         where u.email = $1 and a.state = 'active' and a.verified_at is not null`
      : `select u.id, c.salt, c.password_hash from users u
         join allowed_emails ae on ae.email = u.email join account_credentials c on c.user_id = u.id
         left join account_access a on a.user_id = u.id
         where u.email = $1 and coalesce(a.state, 'active') <> 'deleting'`;
    const { rows: [credential] } = await db.query<{ salt: Buffer; password_hash: Buffer; id: string }>(
      credentialSql,
      [addr],
    );
    let actual: Buffer;
    try {
      actual = await passwordKey(password, credential?.salt ?? dummySalt);
    } catch (error) {
      if (error instanceof CoreError && error.code === 'unavailable') {
        return reply.code(503).send({ error: 'unavailable', message: 'Попробуйте позже' });
      }
      throw error;
    }
    if (!timingSafeEqual(actual, credential?.password_hash ?? dummyHash) || !credential) return invalid();
    const result = await inAccountTransaction(db, async (client) => {
      try {
        const user = await assertAccountAccess(db, credential.id, { client, lock: true });
        const unchanged = await client.query(
          'select 1 from account_credentials where user_id = $1 and password_hash = $2 and salt = $3',
          [credential.id, credential.password_hash, credential.salt],
        );
        if (!unchanged.rowCount) return;
        const token = await issueAccountSession(db, client, signer, user, new Date(now()), config.tokenTtlMs, false);
        return { user, token };
      } catch (error) {
        if (!(error instanceof CoreError && error.code === 'access_denied')) throw error;
      }
    });
    return result ?? invalid();
  });
};
