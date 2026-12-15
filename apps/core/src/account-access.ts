import { createHash, randomUUID } from 'node:crypto';
import { CoreError, verifyToken, type UserDto } from '@ia/shared';
import type { createSigner } from './auth/tokens.js';
import { commercialPolicy } from './commercial-policy.js';
import type { Db } from './db.js';
import { isUuid } from './ids.js';

type Queryable = Pick<Db, 'query'>;
export type AccountSigner = Awaited<ReturnType<typeof createSigner>>;
export const consentBodyVersionMax = 128;
const RECENT_OTP_MS = 10 * 60_000;

interface AccountRow {
  id: string;
  email: string;
  role: UserDto['role'];
  created_at: Date;
  allowed: boolean;
  state: 'active' | 'blocked' | 'deleting' | null;
  verified_at: Date | null;
  consent_version: string | null;
}

interface AccessOptions {
  client?: Queryable;
  lock?: boolean;
  requireConsent?: boolean;
}

export interface AuthenticatedAccount {
  user: UserDto;
  sessionId?: string;
}

async function readAccountRow(db: Db, userId: string, options: AccessOptions = {}): Promise<AccountRow | undefined> {
  if (!isUuid(userId)) return;
  const client = options.client ?? db;
  // Read canonical access in a fresh statement after acquiring the user lock.
  if (options.lock) await client.query('select 1 from users where id = $1 for no key update', [userId]);
  const { rows } = await client.query<AccountRow>(
    `select u.id, u.email, u.role, u.created_at, ae.email is not null as allowed,
            aa.state, aa.verified_at, aa.consent_version
       from users u left join allowed_emails ae on ae.email = u.email
       left join account_access aa on aa.user_id = u.id
       where u.id = $1`,
    [userId],
  );
  return rows[0];
}

function canAccess(db: Db, row: AccountRow, requireConsent = false): boolean {
  const policy = commercialPolicy(db);
  if (row.state === 'deleting') return false;
  if (policy.mode === 'beta') return row.allowed;
  return row.state === 'active' && row.verified_at !== null
    && (!requireConsent || row.consent_version === policy.policyVersion);
}

function userDto(row: AccountRow): UserDto {
  return { id: row.id, email: row.email, role: row.role, createdAt: row.created_at.toISOString() };
}

export async function readAccessibleAccount(db: Db, userId: string, options?: AccessOptions): Promise<UserDto | undefined> {
  const row = await readAccountRow(db, userId, options);
  if (row && canAccess(db, row, options?.requireConsent)) return userDto(row);
}

export async function assertAccountAccess(db: Db, userId: string, options?: AccessOptions): Promise<UserDto> {
  const user = await readAccessibleAccount(db, userId, options);
  if (!user) throw new CoreError('access_denied');
  return user;
}

export function bearerToken(header: string | undefined): string | undefined {
  if (!header || header.length > 4103) return;
  return /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(header)?.[1];
}

const tokenDigest = (token: string) => createHash('sha256').update(token).digest();

export async function issueAccountSession(
  db: Db,
  client: Queryable,
  signer: AccountSigner,
  user: UserDto,
  now: Date,
  tokenTtlMs: number,
  fromCabinetOtp: boolean,
): Promise<string> {
  const sessionId = randomUUID();
  const nowSec = Math.floor(now.getTime() / 1000);
  const token = await signer.sign(user, nowSec, sessionId);
  await client.query(
    `insert into account_sessions (id, user_id, mode, token_digest, created_at, expires_at, otp_authenticated_at)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [sessionId, user.id, commercialPolicy(db).mode, tokenDigest(token), now,
      new Date(nowSec * 1000 + tokenTtlMs), fromCabinetOtp ? now : null],
  );
  return token;
}

export async function authenticateAccount(
  db: Db, jwks: { keys: object[] }, token: string | undefined, now = new Date(),
): Promise<AuthenticatedAccount | undefined> {
  if (!token || token.length > 4096) return;
  let claims: Awaited<ReturnType<typeof verifyToken>>;
  try {
    claims = await verifyToken(jwks, token, Math.floor(now.getTime() / 1000));
  } catch {
    return;
  }
  if (!isUuid(claims.userId)) return;
  const mode = commercialPolicy(db).mode;
  if (claims.sessionId) {
    if (!isUuid(claims.sessionId)) return;
    const session = await db.query(
      `select 1 from account_sessions
       where id = $1 and user_id = $2 and mode = $3 and token_digest = $4
         and revoked_at is null and expires_at > $5`,
      [claims.sessionId, claims.userId, mode, tokenDigest(token), now],
    );
    if (!session.rowCount) return;
  } else if (mode === 'commercial') {
    return;
  }
  const row = await readAccountRow(db, claims.userId);
  if (!row) return;
  if (!canAccess(db, row)) throw new CoreError('access_denied');
  return { user: userDto(row), ...(claims.sessionId ? { sessionId: claims.sessionId } : {}) };
}

export async function assertAccountSession(
  db: Db, client: Queryable, account: AuthenticatedAccount, now: Date, recentOtp = false,
): Promise<void> {
  if (!account.sessionId) {
    if (!recentOtp && commercialPolicy(db).mode === 'beta') return;
    throw new CoreError('access_denied', 'Войдите заново по коду из письма');
  }
  const result = await client.query(
    `select 1 from account_sessions where id = $1 and user_id = $2 and mode = $3
       and revoked_at is null and expires_at > $4
       and (not $5::boolean or otp_authenticated_at > $6)`,
    [account.sessionId, account.user.id, commercialPolicy(db).mode, now, recentOtp,
      new Date(now.getTime() - RECENT_OTP_MS)],
  );
  if (!result.rowCount) throw new CoreError('access_denied', 'Войдите заново по коду из письма');
}

export async function readAccountAccess(db: Db, userId: string) {
  const policy = commercialPolicy(db);
  const row = await readAccountRow(db, userId);
  if (!row || !canAccess(db, row)) throw new CoreError('access_denied');
  return {
    mode: policy.mode,
    state: 'active' as const,
    policyVersion: policy.mode === 'commercial' ? policy.policyVersion : null,
    consentVersion: row.consent_version,
    consentRequired: policy.mode === 'commercial' && row.consent_version !== policy.policyVersion,
    supportEmail: policy.supportEmail,
  };
}

export async function acceptAccountConsent(db: Db, account: AuthenticatedAccount, version: string, now = new Date()) {
  const policy = commercialPolicy(db);
  if (policy.mode !== 'commercial' || version !== policy.policyVersion) {
    throw new CoreError('invalid', 'Условия изменились. Обновите страницу');
  }
  await inAccountTransaction(db, async (client) => {
    await assertAccountAccess(db, account.user.id, { client, lock: true });
    await assertAccountSession(db, client, account, now);
    await client.query(
      `update account_access set consent_version = $2, consented_at = $3, updated_at = $3
        where user_id = $1 and consent_version is distinct from $2`,
      [account.user.id, version, now],
    );
  });
  return readAccountAccess(db, account.user.id);
}

export async function inAccountTransaction<T>(db: Db, run: (client: Queryable) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query('begin');
    const result = await run(client);
    await client.query('commit');
    return result;
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function revokeAccountSessions(db: Db, account: AuthenticatedAccount, all: boolean, now = new Date()): Promise<void> {
  if (!account.sessionId && !all) return; // Pre-upgrade beta tokens can expire naturally.
  await inAccountTransaction(db, async (client) => {
    await assertAccountAccess(db, account.user.id, { client, lock: true });
    if (all) await assertAccountSession(db, client, account, now, true);
    await client.query(
      `update account_sessions set revoked_at = $2 where user_id = $1 and revoked_at is null
       and ($3::boolean or id = $4)`,
      [account.user.id, now, all, account.sessionId ?? null],
    );
    // Do not let an already-approved, unexchanged handoff restore access after logout.
    await client.query("delete from desktop_auth_handoffs where user_id = $1 and status = 'approved'", [account.user.id]);
  });
}

export async function blockAccount(db: Db, email: string, blocked: boolean, now: Date): Promise<void> {
  if (commercialPolicy(db).mode !== 'commercial') throw new CoreError('invalid', 'Команда доступна в коммерческом режиме');
  await inAccountTransaction(db, async (client) => {
    const { rows: [user] } = await client.query<{ id: string }>('select id from users where email = $1 for update', [email]);
    if (!user) throw new CoreError('not_found');
    const changed = await client.query(
      `insert into account_access (user_id, state, blocked_at, created_at, updated_at)
       values ($1, $2, case when $2 = 'blocked' then $3::timestamptz end, $3, $3)
       on conflict (user_id) do update set state = excluded.state, blocked_at = excluded.blocked_at, updated_at = excluded.updated_at
       where account_access.state <> 'deleting'`,
      [user.id, blocked ? 'blocked' : 'active', now],
    );
    if (!changed.rowCount) throw new CoreError('access_denied');
    if (blocked) {
      await client.query('update account_sessions set revoked_at = $2 where user_id = $1 and revoked_at is null', [user.id, now]);
      await client.query("delete from desktop_auth_handoffs where user_id = $1 and status = 'approved'", [user.id]);
      await client.query('delete from login_codes where email = $1', [email]);
    }
  });
}
