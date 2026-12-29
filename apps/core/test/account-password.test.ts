import Fastify from 'fastify';
import { generateKeyPair, verifyToken } from '@ia/shared';
import { describe, expect, it } from 'vitest';
import { setCommercialPolicy } from '../src/commercial-policy.js';
import { loadCoreConfig } from '../src/config.js';
import { createSigner } from '../src/auth/tokens.js';
import {
  desktopPasswordPlugin,
  hasAccountPassword,
  setAccountPassword,
} from '../src/account-password.js';
import type { Db } from '../src/db.js';
import { commercialTestEnv } from './helpers/commercial.js';

interface UserRow {
  id: string;
  email: string;
  role: 'user' | 'admin';
  created_at: Date;
}

interface AccessRow {
  user_id: string;
  state: 'active' | 'blocked' | 'deleting';
  verified_at: Date | null;
  consent_version: string | null;
}

interface CredentialRow {
  user_id: string;
  salt: Buffer;
  password_hash: Buffer;
  updated_at: Date;
}

interface SessionRow {
  id: string;
  user_id: string;
  mode: 'beta' | 'commercial';
  token_digest: Buffer;
  expires_at: Date;
  revoked_at: Date | null;
  otp_authenticated_at: Date | null;
}

function createFakePasswordDb() {
  const users = new Map<string, UserRow>();
  const allowedEmails = new Set<string>();
  const access = new Map<string, AccessRow>();
  const credentials = new Map<string, CredentialRow>();
  const sessions = new Map<string, SessionRow>();
  const rateBuckets = new Map<string, number>();

  const query = async (sql: string, params: unknown[] = []) => {
    const normalized = sql.replace(/\s+/g, ' ').trim().toLowerCase();
    if (normalized === 'begin' || normalized === 'commit' || normalized === 'rollback') {
      return { rows: [], rowCount: 0 };
    }
    if (normalized.startsWith('select 1 from users where id = $1')) {
      const exists = users.has(String(params[0]));
      return { rows: exists ? [{ '?column?': 1 }] : [], rowCount: exists ? 1 : 0 };
    }
    if (normalized.startsWith('select 1 from account_credentials where user_id = $1 and password_hash = $2 and salt = $3')) {
      const row = credentials.get(String(params[0]));
      const ok = Boolean(
        row
        && row.password_hash.equals(params[1] as Buffer)
        && row.salt.equals(params[2] as Buffer),
      );
      return { rows: ok ? [{ '?column?': 1 }] : [], rowCount: ok ? 1 : 0 };
    }
    if (normalized.startsWith('select 1 from account_credentials where user_id = $1')) {
      const exists = credentials.has(String(params[0]));
      return { rows: exists ? [{ '?column?': 1 }] : [], rowCount: exists ? 1 : 0 };
    }
    if (normalized.startsWith('select 1 from account_sessions where id = $1')) {
      const [id, userId, mode, now, recentOtp, recentCutoff] = params as [
        string, string, 'beta' | 'commercial', Date, boolean, Date,
      ];
      const session = sessions.get(id);
      const ok = Boolean(
        session
        && session.user_id === userId
        && session.mode === mode
        && session.revoked_at === null
        && session.expires_at.getTime() > now.getTime()
        && (!recentOtp || (session.otp_authenticated_at !== null && session.otp_authenticated_at.getTime() > recentCutoff.getTime())),
      );
      return { rows: ok ? [{ '?column?': 1 }] : [], rowCount: ok ? 1 : 0 };
    }
    if (normalized.startsWith('select u.id, u.email, u.role, u.created_at, ae.email is not null as allowed')) {
      const u = users.get(String(params[0]));
      if (!u) return { rows: [], rowCount: 0 };
      const a = access.get(u.id);
      return {
        rows: [{
          ...u,
          allowed: allowedEmails.has(u.email),
          state: a?.state ?? null,
          verified_at: a?.verified_at ?? null,
          consent_version: a?.consent_version ?? null,
        }],
        rowCount: 1,
      };
    }
    if (normalized.startsWith('insert into account_access')) {
      const [userId, now] = params as [string, Date];
      if (!access.has(userId)) {
        access.set(userId, { user_id: userId, state: 'active', verified_at: now, consent_version: null });
      }
      return { rows: [], rowCount: 1 };
    }
    if (normalized.startsWith('insert into account_credentials')) {
      const [userId, salt, password_hash, updated_at] = params as [string, Buffer, Buffer, Date];
      if (!access.has(userId)) {
        const err = Object.assign(new Error('foreign key violation'), { code: '23503' });
        throw err;
      }
      credentials.set(userId, { user_id: userId, salt, password_hash, updated_at });
      return { rows: [], rowCount: 1 };
    }
    if (normalized.startsWith('delete from account_credentials where user_id = $1')) {
      const deleted = credentials.delete(String(params[0]));
      return { rows: [], rowCount: deleted ? 1 : 0 };
    }
    if (normalized.startsWith('update account_sessions set revoked_at = $2 where user_id = $1 and id <> $3')) {
      const [userId, now, keepId] = params as [string, Date, string | undefined];
      let count = 0;
      for (const session of sessions.values()) {
        if (session.user_id === userId && session.id !== keepId && session.revoked_at === null) {
          session.revoked_at = now;
          count += 1;
        }
      }
      return { rows: [], rowCount: count };
    }
    if (normalized.startsWith('delete from desktop_auth_handoffs')) {
      return { rows: [], rowCount: 0 };
    }
    if (normalized.startsWith('insert into auth_rate_buckets')) {
      const [key, windowStart, , limit] = params as [Buffer, Date, Date, number];
      expect(key.length).toBe(32);
      const mapKey = `${key.toString('hex')}:${windowStart.toISOString()}`;
      const current = rateBuckets.get(mapKey) ?? 0;
      if (current >= limit) return { rows: [], rowCount: 0 };
      rateBuckets.set(mapKey, current + 1);
      return { rows: [], rowCount: 1 };
    }
    if (normalized.startsWith('select u.id, c.salt, c.password_hash from users u join account_access a')) {
      const email = String(params[0]);
      const u = [...users.values()].find((item) => item.email === email);
      if (!u) return { rows: [], rowCount: 0 };
      const a = access.get(u.id);
      const c = credentials.get(u.id);
      if (!a || !c || a.state !== 'active' || a.verified_at === null) return { rows: [], rowCount: 0 };
      return { rows: [{ id: u.id, salt: c.salt, password_hash: c.password_hash }], rowCount: 1 };
    }
    if (normalized.startsWith('select u.id, c.salt, c.password_hash from users u join allowed_emails ae')) {
      const email = String(params[0]);
      const u = [...users.values()].find((item) => item.email === email);
      if (!u || !allowedEmails.has(u.email)) return { rows: [], rowCount: 0 };
      const a = access.get(u.id);
      const c = credentials.get(u.id);
      if (!c || (a?.state ?? 'active') === 'deleting') return { rows: [], rowCount: 0 };
      return { rows: [{ id: u.id, salt: c.salt, password_hash: c.password_hash }], rowCount: 1 };
    }
    if (normalized.startsWith('insert into account_sessions')) {
      const [id, user_id, mode, token_digest, , expires_at, otp_authenticated_at] = params as [
        string, string, 'beta' | 'commercial', Buffer, Date, Date, Date | null,
      ];
      sessions.set(id, { id, user_id, mode, token_digest, expires_at, revoked_at: null, otp_authenticated_at });
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`Unexpected SQL in unit test: ${normalized}`);
  };

  const client = { query, release: () => undefined };
  const db = { query, connect: async () => client } as unknown as Db;
  return { db, users, allowedEmails, access, credentials, sessions, rateBuckets };
}

describe('desktop password authentication in beta and commercial modes', () => {
  it('supports setting, verifying, rotating, and deleting passwords in beta mode without returning 404', async () => {
    const store = createFakePasswordDb();
    const config = loadCoreConfig({});
    expect(config.commercial.mode).toBe('beta');
    setCommercialPolicy(store.db, config.commercial);

    const nowMs = Date.UTC(2026, 11, 21, 10, 0, 0);
    const now = new Date(nowMs);
    const userId = '11111111-1111-4111-8111-111111111111';
    const sessionId = '22222222-2222-4222-8222-222222222222';
    const email = 'beta-user@example.test';
    store.users.set(userId, { id: userId, email, role: 'user', created_at: now });
    store.allowedEmails.add(email);
    // Intentionally omit account_access row to verify beta setAccountPassword creates it for FK safety.
    store.sessions.set(sessionId, {
      id: sessionId,
      user_id: userId,
      mode: 'beta',
      token_digest: Buffer.alloc(32, 1),
      expires_at: new Date(nowMs + 3_600_000),
      revoked_at: null,
      otp_authenticated_at: now,
    });

    const signer = await createSigner((await generateKeyPair()).privatePem);
    const app = Fastify();
    await app.register(desktopPasswordPlugin, {
      prefix: '/desktop/v1/auth',
      db: store.db,
      signer,
      config,
      now: () => nowMs,
    });

    try {
      expect(await hasAccountPassword(store.db, userId)).toBe(false);

      // Before password is set, endpoint must return 401 (not 404 unsupported).
      const beforeSet = await app.inject({
        method: 'POST',
        url: '/desktop/v1/auth/password',
        payload: { email, password: 'my-beta-password-123' },
      });
      expect(beforeSet.statusCode).toBe(401);

      const account = {
        user: { id: userId, email, role: 'user' as const, createdAt: now.toISOString() },
        sessionId,
      };
      await setAccountPassword(store.db, account, 'my-beta-password-123', now);
      expect(await hasAccountPassword(store.db, userId)).toBe(true);

      const ok = await app.inject({
        method: 'POST',
        url: '/desktop/v1/auth/password',
        payload: { email: '  BETA-USER@example.test ', password: 'my-beta-password-123' },
      });
      expect(ok.statusCode).toBe(200);
      const body = ok.json() as { user: { id: string; email: string }; token: string };
      expect(body.user).toMatchObject({ id: userId, email });
      const claims = await verifyToken(signer.jwks(), body.token, Math.floor(nowMs / 1000));
      expect(claims.userId).toBe(userId);
      expect(claims.sessionId).toBeTruthy();

      const issuedSession = store.sessions.get(claims.sessionId!);
      expect(issuedSession?.mode).toBe('beta');
      expect(issuedSession?.otp_authenticated_at).toBeNull();

      // Wrong password returns 401.
      const wrong = await app.inject({
        method: 'POST',
        url: '/desktop/v1/auth/password',
        payload: { email, password: 'wrong-password-123' },
      });
      expect(wrong.statusCode).toBe(401);

      // Removing email from beta allowlist denies password login with 401.
      store.allowedEmails.delete(email);
      const disallowed = await app.inject({
        method: 'POST',
        url: '/desktop/v1/auth/password',
        payload: { email, password: 'my-beta-password-123' },
      });
      expect(disallowed.statusCode).toBe(401);
      store.allowedEmails.add(email);

      // Deleting password removes credentials and revokes desktop session.
      await setAccountPassword(store.db, account, null, now);
      expect(await hasAccountPassword(store.db, userId)).toBe(false);
      expect(store.sessions.get(claims.sessionId!)?.revoked_at).not.toBeNull();
      expect(store.sessions.get(sessionId)?.revoked_at).toBeNull();
    } finally {
      await app.close();
    }
  });

  it('keeps commercial password login and access checks working', async () => {
    const store = createFakePasswordDb();
    const config = loadCoreConfig(commercialTestEnv({}));
    expect(config.commercial.mode).toBe('commercial');
    setCommercialPolicy(store.db, config.commercial);

    const nowMs = Date.UTC(2026, 11, 21, 10, 0, 0);
    const now = new Date(nowMs);
    const userId = '33333333-3333-4333-8333-333333333333';
    const sessionId = '44444444-4444-4444-8444-444444444444';
    const email = 'commercial-user@example.test';
    store.users.set(userId, { id: userId, email, role: 'user', created_at: now });
    store.access.set(userId, { user_id: userId, state: 'active', verified_at: now, consent_version: null });
    store.sessions.set(sessionId, {
      id: sessionId,
      user_id: userId,
      mode: 'commercial',
      token_digest: Buffer.alloc(32, 2),
      expires_at: new Date(nowMs + 3_600_000),
      revoked_at: null,
      otp_authenticated_at: now,
    });

    const signer = await createSigner((await generateKeyPair()).privatePem);
    const app = Fastify();
    await app.register(desktopPasswordPlugin, {
      prefix: '/desktop/v1/auth',
      db: store.db,
      signer,
      config,
      now: () => nowMs,
    });

    try {
      const account = {
        user: { id: userId, email, role: 'user' as const, createdAt: now.toISOString() },
        sessionId,
      };
      await setAccountPassword(store.db, account, 'commercial-password-123', now);
      expect(await hasAccountPassword(store.db, userId)).toBe(true);

      const ok = await app.inject({
        method: 'POST',
        url: '/desktop/v1/auth/password',
        payload: { email, password: 'commercial-password-123' },
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toMatchObject({ user: { id: userId, email }, token: expect.any(String) });

      store.access.set(userId, { user_id: userId, state: 'blocked', verified_at: now, consent_version: null });
      const blocked = await app.inject({
        method: 'POST',
        url: '/desktop/v1/auth/password',
        payload: { email, password: 'commercial-password-123' },
      });
      expect(blocked.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});
