import * as grpc from '@grpc/grpc-js';
import pino, { type Logger } from 'pino';
import { CoreError, verifyToken, type AuthUser, type CoreApi } from '@ia/shared';
import { grpcError, toGrpcError } from './errors.js';

export interface Verifier {
  verify(token: string): Promise<AuthUser>;
  /** Loads the keys once; when the core is down, keeps retrying in the background with pauses doubling from 1 s up to 30 s. Resolves after the first attempt. */
  start(firstRetryMs?: number): Promise<void>;
  /** Stops background retries and waits for the current key request to settle. */
  stop(): Promise<void>;
  /** Drops the cached keys (for tests). */
  reset(): void;
}

const REFRESH_MS = 10 * 60 * 1000;
const FETCH_GAP_MS = 60 * 1000;
const KEYS_RETRY_FIRST_MS = 1000;
const KEYS_RETRY_MAX_MS = 30_000;

const kidOf = (token: string): string | undefined => {
  try {
    const kid = (JSON.parse(Buffer.from(token.split('.')[0] ?? '', 'base64url').toString()) as { kid?: unknown }).kid;
    return typeof kid === 'string' ? kid : undefined;
  } catch { return undefined; }
};

/**
 * Verifies tokens against the core's keys. The keys are cached; they are re-read every 10 minutes and when a token
 * names an unknown kid, but never more often than once a minute. A failed refresh keeps the previous keys, so a core
 * outage does not log users out; only a node that never loaded any keys answers 14.
 */
export function createVerifier(core: CoreApi, now: () => number = Date.now, log: Logger = pino({ level: 'silent' }),
  remote?: (userId: string, token: string, expiresAt: number) => Promise<void>): Verifier {
  let keys: { keys: object[] } | null = null;
  let fetchedAt = 0;
  let lastAttempt = -Infinity;
  let inflight: Promise<boolean> | null = null;
  let retry: NodeJS.Timeout | null = null;
  let retryGeneration = 0;

  /** One attempt to read the keys; true when they were loaded. Without any keys the error propagates. */
  const load = (): Promise<boolean> => {
    inflight ??= (async () => {
      lastAttempt = now();
      try {
        keys = await core.jwks();
        fetchedAt = now();
        return true;
      } catch (e) {
        if (!keys) throw e;
        log.warn({ err: (e as Error).message }, 'refreshing token keys failed, using the previous keys');
        return false;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  };
  const gapPassed = () => now() - lastAttempt >= FETCH_GAP_MS;

  return {
    reset() { keys = null; fetchedAt = 0; lastAttempt = -Infinity; },
    async stop() {
      retryGeneration++;
      if (retry) clearTimeout(retry);
      retry = null;
      await inflight?.catch(() => undefined);
    },
    async start(firstRetryMs = KEYS_RETRY_FIRST_MS) {
      const generation = ++retryGeneration;
      let pause = firstRetryMs;
      const attempt = async (): Promise<void> => {
        try { await load(); retry = null; } catch (e) {
          if (generation !== retryGeneration) return;
          log.warn({ err: (e as Error).message, retryInMs: pause }, 'loading token keys failed, will retry');
          retry = setTimeout(() => void attempt(), pause);
          retry.unref();
          pause = Math.min(pause * 2, KEYS_RETRY_MAX_MS);
        }
      };
      await attempt();
    },
    async verify(token) {
      const kid = kidOf(token);
      if (kid === undefined) throw new Error('malformed token');
      if (!keys) await load();
      else if (now() - fetchedAt >= REFRESH_MS && gapPassed()) void load();
      const known = () => (keys!.keys as { kid?: string }[]).some((k) => k.kid === kid);
      if (!known() && (inflight || gapPassed())) await load();
      if (!known()) throw new Error('unknown key id');
      const user = await verifyToken(keys!, token, Math.floor(now() / 1000));
      if (remote) {
        // The shared verifier already validated this exact signed payload and its exp claim.
        const { exp } = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { exp: number };
        await remote(user.userId, token, exp * 1000);
      }
      return user;
    },
  };
}

type AuthedHandler = (user: AuthUser, call: any, cb?: any) => void;

function fail(call: any, cb: unknown, err: grpc.ServiceError): void {
  if (typeof cb === 'function') cb(err);
  else call.emit('error', err);
}

/** Wraps a handler: the token from the `authorization` metadata is verified first, the handler gets the user. */
export function withAuth(v: Verifier, h: AuthedHandler): grpc.UntypedHandleCall {
  return ((call: any, cb?: any) => {
    const raw = String(call.metadata?.get('authorization')?.[0] ?? '');
    const token = raw.replace(/^Bearer\s+/i, '').trim();
    if (!token) return fail(call, cb, grpcError(grpc.status.UNAUTHENTICATED, 'unauthenticated'));
    v.verify(token).then(
      (user) => {
        try { h(user, call, cb); } catch (e) { fail(call, cb, toGrpcError(e)); }
      },
      (e) => fail(call, cb, e instanceof CoreError ? toGrpcError(e) : grpcError(grpc.status.UNAUTHENTICATED, 'unauthenticated')),
    );
  }) as grpc.UntypedHandleCall;
}

/** Wraps handlers declared as (user, call, cb) with withAuth. */
export function authAll(v: Verifier, handlers: Record<string, AuthedHandler>): Record<string, grpc.UntypedHandleCall> {
  return Object.fromEntries(Object.entries(handlers).map(([k, h]) => [k, withAuth(v, h)]));
}
