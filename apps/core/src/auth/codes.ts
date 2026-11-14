import { createHash, randomInt } from 'node:crypto';
import { CoreError, newId, type UserDto } from '@ia/shared';
import type { Db } from '../db.js';
import { loadCoreConfig } from '../config.js';

const cfg = loadCoreConfig({});

const hashCode = (code: string): string => createHash('sha256').update(code).digest('hex');

export function normalizeEmail(s: string): string {
  return s.trim().toLowerCase();
}

export async function allowEmail(db: Db, email: string): Promise<void> {
  await db.query('insert into allowed_emails (email) values ($1) on conflict do nothing', [normalizeEmail(email)]);
}

export async function disallowEmail(db: Db, email: string): Promise<void> {
  await db.query('delete from allowed_emails where email = $1', [normalizeEmail(email)]);
}

export async function listAllowed(db: Db): Promise<string[]> {
  const { rows } = await db.query<{ email: string }>('select email from allowed_emails order by email');
  return rows.map((r) => r.email);
}

export async function isAllowed(db: Db, email: string): Promise<boolean> {
  const { rowCount } = await db.query('select 1 from allowed_emails where email = $1', [normalizeEmail(email)]);
  return rowCount === 1;
}

/**
 * Issues a code; a code sent less than `resendMs` ago is kept (code_already_sent),
 * unless `replace` is set (admin command: the previous code is overwritten, attempts reset).
 * A resend keeps the attempts already spent on a previous code that has not expired yet.
 */
export async function requestCode(
  db: Db, email: string, now: Date, fixedCode?: string, replace = false,
): Promise<{ code: string }> {
  const addr = normalizeEmail(email);
  if (!(await isAllowed(db, addr))) throw new CoreError('not_allowed');
  const code = fixedCode ?? String(randomInt(0, 10 ** cfg.codeLength)).padStart(cfg.codeLength, '0');
  const { rowCount } = await db.query(
    `insert into login_codes (email, code_hash, expires_at, attempts_left, sent_at)
     values ($1, $2, $3, $4, $5)
     on conflict (email) do update set code_hash = excluded.code_hash, expires_at = excluded.expires_at,
       attempts_left = case when $7 or login_codes.expires_at <= $5 then excluded.attempts_left
                            else login_codes.attempts_left end,
       sent_at = excluded.sent_at
     where $7 or login_codes.sent_at <= $6`,
    [addr, hashCode(code), new Date(now.getTime() + cfg.codeTtlMs), cfg.codeAttempts, now,
      new Date(now.getTime() - cfg.resendMs), replace],
  );
  if (rowCount === 0) throw new CoreError('code_already_sent');
  return { code };
}

type Queryable = Pick<Db, 'query'>;

/** Inserts the user with an empty active context when the email is new; returns the row. */
async function insertUserIfNew(q: Queryable, addr: string, now: Date): Promise<{ user: UserDto }> {
  const created = await q.query(
    'insert into users (id, email, created_at) values ($1, $2, $3) on conflict (email) do nothing returning id',
    [newId(), addr, now],
  );
  const { rows } = await q.query<{ id: string; email: string; role: 'user' | 'admin'; created_at: Date }>(
    'select id, email, role, created_at from users where email = $1', [addr]);
  const u = rows[0]!;
  if (created.rowCount === 1) await q.query('insert into contexts (id, user_id) values ($1, $2)', [newId(), u.id]);
  return { user: { id: u.id, email: u.email, role: u.role, createdAt: u.created_at.toISOString() } };
}

/** The user with this email; created (with an empty context) when the email is allowed, else not_allowed. */
export async function ensureUser(db: Db, email: string, now: Date): Promise<UserDto> {
  const addr = normalizeEmail(email);
  const existing = await db.query('select id from users where email = $1', [addr]);
  if (existing.rowCount === 0 && !(await isAllowed(db, addr))) throw new CoreError('not_allowed');
  const client = await db.connect();
  try {
    await client.query('begin');
    const { user } = await insertUserIfNew(client, addr, now);
    await client.query('commit');
    return user;
  } catch (e) {
    await client.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

/** Checks the code (every try spends an attempt), consumes it, creates the user on first login. */
export async function confirmCode(db: Db, email: string, code: string, now: Date): Promise<UserDto> {
  const addr = normalizeEmail(email);
  const client = await db.connect();
  try {
    await client.query('begin');
    if ((await client.query('select 1 from allowed_emails where email = $1', [addr])).rowCount === 0) {
      await client.query('rollback');
      throw new CoreError('not_allowed');
    }
    const spent = await client.query<{ code_hash: string }>(
      `update login_codes set attempts_left = attempts_left - 1
       where email = $1 and attempts_left > 0 and expires_at > $2 returning code_hash`,
      [addr, now],
    );
    if (spent.rowCount === 0 || spent.rows[0]!.code_hash !== hashCode(code.trim())) {
      await client.query('commit');
      throw new CoreError('invalid_code');
    }
    await client.query('delete from login_codes where email = $1', [addr]);
    const { user } = await insertUserIfNew(client, addr, now);
    await client.query('commit');
    return user;
  } catch (e) {
    await client.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}
