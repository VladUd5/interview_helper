import { createHash, createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { CoreError, newId, type UserDto } from '@ia/shared';
import type { Db } from '../db.js';
import { loadCoreConfig } from '../config.js';
import { commercialPolicy } from '../commercial-policy.js';
import { ensureTrial } from '../entitlements.js';
import { inAccountTransaction, issueAccountSession, type AccountSigner } from '../account-access.js';
import { resolveClientIp } from '../rate-limit.js';
import type { Mailer } from './mailer.js';

const cfg = loadCoreConfig({});

const OTP_RATE_WINDOW_MS = 60 * 60_000;
type Queryable = Pick<Db, 'query'>;

function authDigest(secret: string, domain: string, ...parts: string[]): Buffer {
  if (!secret) throw new Error('OTP secret is not configured');
  return createHmac('sha256', secret).update(JSON.stringify([domain, ...parts])).digest();
}

function hashCode(code: string, email: string, secret?: string): Buffer {
  return secret === undefined
    ? createHash('sha256').update(code).digest()
    : authDigest(secret, 'otp-v1', email, code);
}

function normalizeIp(value: string): string | undefined {
  const withoutScope = value.split('%', 1)[0] ?? '';
  if (isIP(withoutScope) === 4) return withoutScope;
  if (isIP(withoutScope) !== 6) return;
  const canonical = new URL(`http://[${withoutScope}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})$/.exec(canonical);
  if (!mapped) return canonical;
  const high = Number.parseInt(mapped[1]!, 16);
  const low = Number.parseInt(mapped[2]!, 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

export function commercialAuthIp(peer: string, forwardedFor: string | string[] | undefined): string {
  return normalizeIp(resolveClientIp(peer, forwardedFor)) ?? normalizeIp(peer) ?? 'unknown';
}

export async function countAuthAttempt(db: Db, action: 'start' | 'confirm' | 'password', addr: string, ip: string, now: Date): Promise<boolean> {
  const policy = commercialPolicy(db);
  const limits = policy.authLimits;
  const windowStart = Math.floor(now.getTime() / OTP_RATE_WINDOW_MS) * OTP_RATE_WINDOW_MS;
  return inAccountTransaction(db, async (client) => {
    const count = async (dimension: 'ip' | 'email', value: string, limit: number) => {
      const key = policy.mode === 'commercial'
        ? authDigest(policy.otpSecret, 'otp-rate-v1', action, dimension, value)
        : createHash('sha256').update(JSON.stringify(['otp-rate-v1', action, dimension, value])).digest();
      const result = await client.query(
        `insert into auth_rate_buckets (bucket_key, window_start, request_count, expires_at)
         values ($1, $2, 1, $3)
         on conflict (bucket_key, window_start) do update set request_count = auth_rate_buckets.request_count + 1
         where auth_rate_buckets.request_count < $4`,
        [key, new Date(windowStart), new Date(windowStart + OTP_RATE_WINDOW_MS), limit],
      );
      return result.rowCount === 1;
    };
    // IP first, to bound the number of newly allocated email buckets per source.
    if (!(await count('ip', normalizeIp(ip) ?? 'unknown', action === 'start' ? limits.startIp : limits.confirmIp))) return false;
    return count('email', addr, action === 'start' ? limits.startEmail : limits.confirmEmail);
  });
}

async function commercialEmailEligible(
  client: Queryable, addr: string, allowRegistration: boolean, lock = false,
): Promise<boolean> {
  if (lock) await client.query('select 1 from users where email = $1 for update', [addr]);
  const { rows: [existing] } = await client.query<{ state: string | null; allowed: boolean; verified_at: Date | null }>(
    `select aa.state, aa.verified_at, ae.email is not null as allowed
       from users u left join account_access aa on aa.user_id = u.id
       left join allowed_emails ae on ae.email = u.email
       where u.email = $1`,
    [addr],
  );
  if (!existing) return allowRegistration;
  if (!allowRegistration) return existing.state === 'active' && existing.verified_at !== null;
  return existing.state === 'active' || (existing.state === null && existing.allowed);
}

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
  if (commercialPolicy(db).mode !== 'beta') throw new CoreError('not_allowed');
  const addr = normalizeEmail(email);
  if (!(await isAllowed(db, addr))) throw new CoreError('not_allowed');
  return storeCode(db, addr, now, fixedCode, replace);
}

async function storeCode(
  db: Queryable, addr: string, now: Date, fixedCode?: string, replace = false, secret?: string,
): Promise<{ code: string }> {
  const code = fixedCode ?? String(randomInt(0, 10 ** cfg.codeLength)).padStart(cfg.codeLength, '0');
  const { rowCount } = await db.query(
    `insert into login_codes (email, code_hash, expires_at, attempts_left, sent_at)
     values ($1, $2, $3, $4, $5)
     on conflict (email) do update set code_hash = excluded.code_hash, expires_at = excluded.expires_at,
       attempts_left = case when $7 or login_codes.expires_at <= $5 then excluded.attempts_left
                            else login_codes.attempts_left end,
       sent_at = excluded.sent_at
     where $7 or login_codes.sent_at <= $6`,
    [addr, hashCode(code, addr, secret).toString('hex'), new Date(now.getTime() + cfg.codeTtlMs), cfg.codeAttempts, now,
      new Date(now.getTime() - cfg.resendMs), replace],
  );
  if (rowCount === 0) throw new CoreError('code_already_sent');
  return { code };
}

/** Commercial starts use the same public response for absent, existing, blocked and throttled addresses. */
export async function deliverLoginCode(
  db: Db, mailer: Mailer, email: string, now: Date, ip: string, fixedCode?: string, allowRegistration = false,
): Promise<void> {
  const addr = normalizeEmail(email);
  const policy = commercialPolicy(db);
  if (policy.mode === 'beta') {
    await mailer.sendCode(addr, (await requestCode(db, addr, now, fixedCode)).code);
    return;
  }
  if (!(await countAuthAttempt(db, 'start', addr, ip, now)) || !(await commercialEmailEligible(db, addr, allowRegistration))) return;
  let code: string;
  try {
    ({ code } = await storeCode(db, addr, now, undefined, false, policy.otpSecret));
  } catch (error) {
    if (error instanceof CoreError && error.code === 'code_already_sent') return;
    throw error;
  }
  // Do not encode per-recipient delivery, rejection, or throttling in the public response.
  await mailer.sendCode(addr, code).catch(() => undefined);
}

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
  if (commercialPolicy(db).mode === 'commercial') {
    const { rows: [user] } = await db.query<{ id: string; email: string; role: UserDto['role']; created_at: Date }>(
      'select id, email, role, created_at from users where email = $1', [addr],
    );
    if (!user) throw new CoreError('not_allowed');
    // The operator CLI cannot register accounts, even when an existing one is deleted concurrently.
    return { id: user.id, email: user.email, role: user.role, createdAt: user.created_at.toISOString() };
  }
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

interface LoginSessionOptions {
  signer: AccountSigner;
  tokenTtlMs: number;
  ip: string;
  allowRegistration?: boolean;
}

/** Checks the code, consumes it, and commits the user, trial and session together. */
export async function confirmLogin(
  db: Db, email: string, code: string, now: Date, options: LoginSessionOptions,
): Promise<{ user: UserDto; token: string }> {
  return confirm(db, email, code, now, options);
}

/** Legacy callers and tests do not issue a network session. */
export async function confirmCode(db: Db, email: string, code: string, now: Date): Promise<UserDto> {
  return (await confirm(db, email, code, now)).user;
}

async function confirm(
  db: Db, email: string, code: string, now: Date, options: LoginSessionOptions,
): Promise<{ user: UserDto; token: string }>;
async function confirm(db: Db, email: string, code: string, now: Date): Promise<{ user: UserDto }>;
async function confirm(
  db: Db, email: string, code: string, now: Date, options?: LoginSessionOptions,
): Promise<{ user: UserDto; token?: string }> {
  const addr = normalizeEmail(email);
  const policy = commercialPolicy(db);
  const commercial = policy.mode === 'commercial';
  if (commercial && (!options || !(await countAuthAttempt(db, 'confirm', addr, options.ip, now)))) {
    throw new CoreError('invalid_code');
  }
  const result = await inAccountTransaction(db, async (client) => {
    if (commercial) {
      if (!(await commercialEmailEligible(client, addr, options?.allowRegistration === true, true))) return;
    } else if (!(await client.query('select 1 from allowed_emails where email = $1', [addr])).rowCount) {
      throw new CoreError('not_allowed');
    }
    const { rows: [spent] } = await client.query<{ code_hash: string }>(
      `update login_codes set attempts_left = attempts_left - 1
       where email = $1 and attempts_left > 0 and expires_at > $2 returning code_hash`,
      [addr, now],
    );
    if (!spent) return; // Returning here commits the spent attempt.
    const expected = Buffer.from(spent.code_hash, 'hex');
    const actual = hashCode(code.trim(), addr, commercial ? policy.otpSecret : undefined);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return;

    await client.query('delete from login_codes where email = $1', [addr]);
    const { user } = await insertUserIfNew(client, addr, now);
    await client.query(
      `insert into account_access (user_id, state, verified_at, created_at, updated_at)
       values ($1, 'active', $2, $2, $2)
       on conflict (user_id) do update set verified_at = excluded.verified_at, updated_at = excluded.updated_at
       where account_access.verified_at is null and account_access.state = 'active'`,
      [user.id, now],
    );
    if (commercial) await ensureTrial(client, user.id, now, policy);
    if (!options) return { user };
    const token = await issueAccountSession(db, client, options.signer, user, now, options.tokenTtlMs,
      options.allowRegistration === true);
    return { user, token };
  });
  if (!result) throw new CoreError('invalid_code');
  return result;
}
