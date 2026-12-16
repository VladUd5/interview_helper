import type * as grpc from '@grpc/grpc-js';
import pino, { type Logger } from 'pino';
import { CoreError, type CoreApi, type UserDto } from '@ia/shared';
import { toGrpcError } from '../errors.js';
import type { Handlers } from '../server.js';

export const toUserMsg = (u: { id: string; email: string; role: 'user' | 'admin' }) =>
  ({ id: u.id, email: u.email, firstName: '', lastName: '', isAdmin: u.role === 'admin' });

export function extractGrpcClientIp(call: { metadata?: grpc.Metadata; getPeer?(): string }): string | undefined {
  const xffValues = call.metadata?.get('x-forwarded-for');
  if (xffValues && xffValues.length > 0) {
    const raw = xffValues.filter((v): v is string => typeof v === 'string').join(',');
    const parts = raw.split(',').map((p) => p.trim()).filter(Boolean);
    const rightmost = parts[parts.length - 1];
    if (rightmost && rightmost.length <= 64) return rightmost;
  }
  const peer = call.getPeer?.();
  if (!peer) return undefined;
  const cleaned = peer.replace(/^ipv[46]:/, '');
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(cleaned);
  if (bracketed?.[1] && bracketed[1].length <= 64) return bracketed[1];
  const host = cleaned.replace(/:\d+$/, '');
  return host && host.length <= 64 ? host : undefined;
}

/** Unary handler without auth: the async function gets the request, errors go through toGrpcError. */
export function unaryAnon<Req>(fn: (req: Req, call: grpc.ServerUnaryCall<Req, unknown>) => Promise<object>): grpc.UntypedHandleCall {
  return ((call: grpc.ServerUnaryCall<Req, unknown>, cb: grpc.sendUnaryData<object>) => {
    fn(call.request, call).then((r) => cb(null, r), (e) => cb(toGrpcError(e)));
  }) as grpc.UntypedHandleCall;
}

/** The four login methods: no token needed. */
export function authHandlers(core: CoreApi, log: Logger = pino({ level: 'silent' })): Handlers {
  const outcome = (e: unknown) => (e instanceof CoreError ? e.code : 'error');
  const start = unaryAnon<{ email: string }>(async (r, call) => {
    try {
      await core.startLogin(r.email, extractGrpcClientIp(call));
    } catch (e) {
      log.info({ outcome: outcome(e) }, 'login start rejected');
      throw e;
    }
    log.info({ outcome: 'sent' }, 'login start');
    return { success: true };
  });
  const confirm = unaryAnon<{ email: string; code: string }>(async (r, call) => {
    let res: Awaited<ReturnType<CoreApi['confirmLogin']>>;
    try {
      res = await core.confirmLogin(r.email, r.code, extractGrpcClientIp(call));
    } catch (e) {
      log.info({ outcome: outcome(e) }, 'login confirm rejected');
      throw e;
    }
    const { token, user } = res;
    log.info({ userId: user.id }, 'login confirmed');
    return { user: toUserMsg(user as UserDto), token, showReferralSourceSurvey: false };
  });
  return {
    startEmailLogin: start,
    startEmailRegistration: start,
    confirmEmailLogin: confirm,
    confirmEmailRegistration: confirm,
  };
}
