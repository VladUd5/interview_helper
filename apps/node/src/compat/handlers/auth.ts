import type * as grpc from '@grpc/grpc-js';
import type { CoreApi, UserDto } from '@ia/shared';
import { toGrpcError } from '../errors.js';
import type { Handlers } from '../server.js';

export const toUserMsg = (u: { id: string; email: string; role: 'user' | 'admin' }) =>
  ({ id: u.id, email: u.email, firstName: '', lastName: '', isAdmin: u.role === 'admin' });

/** Unary handler without auth: the async function gets the request, errors go through toGrpcError. */
export function unaryAnon<Req>(fn: (req: Req) => Promise<object>): grpc.UntypedHandleCall {
  return ((call: grpc.ServerUnaryCall<Req, unknown>, cb: grpc.sendUnaryData<object>) => {
    fn(call.request).then((r) => cb(null, r), (e) => cb(toGrpcError(e)));
  }) as grpc.UntypedHandleCall;
}

/** The four login methods: no token needed. */
export function authHandlers(core: CoreApi): Handlers {
  const start = unaryAnon<{ email: string }>(async (r) => {
    await core.startLogin(r.email);
    return { success: true };
  });
  const confirm = unaryAnon<{ email: string; code: string }>(async (r) => {
    const { token, user } = await core.confirmLogin(r.email, r.code);
    return { user: toUserMsg(user as UserDto), token, showReferralSourceSurvey: false };
  });
  return {
    startEmailLogin: start,
    startEmailRegistration: start,
    confirmEmailLogin: confirm,
    confirmEmailRegistration: confirm,
  };
}
