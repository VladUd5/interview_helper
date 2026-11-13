import * as grpc from '@grpc/grpc-js';
import { CoreError, verifyToken, type AuthUser, type CoreApi } from '@ia/shared';
import { grpcError, toGrpcError } from './errors.js';

export interface Verifier {
  verify(token: string): Promise<AuthUser>;
  /** Drops the cached keys (for tests). */
  reset(): void;
}

const REFRESH_MS = 10 * 60 * 1000;

/** Verifies tokens against the core's keys; keys are cached, re-read every 10 minutes and on an unknown kid. */
export function createVerifier(core: CoreApi, now: () => number = Date.now): Verifier {
  let keys: { keys: object[] } | null = null;
  let fetchedAt = 0;
  let inflight: Promise<{ keys: object[] }> | null = null;

  const load = (): Promise<{ keys: object[] }> => {
    inflight ??= core.jwks().then(
      (k) => { keys = k; fetchedAt = now(); inflight = null; return k; },
      (e) => { inflight = null; throw e; },
    );
    return inflight;
  };

  return {
    reset() { keys = null; fetchedAt = 0; },
    async verify(token) {
      let current = keys && now() - fetchedAt < REFRESH_MS ? keys : await load();
      const kid = (() => {
        try { return (JSON.parse(Buffer.from(token.split('.')[0] ?? '', 'base64url').toString()) as { kid?: string }).kid; }
        catch { return undefined; }
      })();
      if (!(current.keys as { kid?: string }[]).some((k) => k.kid === kid)) current = await load();
      return verifyToken(current, token, Math.floor(now() / 1000));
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
