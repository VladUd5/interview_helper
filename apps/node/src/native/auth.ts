import * as grpc from '@grpc/grpc-js';
import { CoreError, type CoreApi } from '@ia/shared';
import { grpcError } from '../compat/errors.js';
import { extractGrpcClientIp } from '../compat/handlers/auth.js';
import type { Handlers } from '../compat/server.js';

// Never forward core exception messages or log authentication payloads.
function authError(error: unknown): grpc.ServiceError {
  if (error instanceof CoreError) {
    switch (error.code) {
      case 'not_allowed':
      case 'access_denied':
        return grpcError(grpc.status.PERMISSION_DENIED, 'Доступ закрыт');
      case 'code_already_sent':
        return grpcError(grpc.status.RESOURCE_EXHAUSTED, 'Код уже отправлен');
      case 'invalid_code':
        return grpcError(grpc.status.INVALID_ARGUMENT, 'Неверный код');
      case 'invalid':
        return grpcError(grpc.status.INVALID_ARGUMENT, 'Неверный запрос');
      case 'unavailable':
        return grpcError(grpc.status.UNAVAILABLE, 'Сервер временно недоступен');
    }
  }
  return grpcError(grpc.status.INTERNAL, 'Внутренняя ошибка');
}

function unary<Req>(fn: (request: Req, call: grpc.ServerUnaryCall<Req, object>) => Promise<object>): grpc.UntypedHandleCall {
  return ((call: grpc.ServerUnaryCall<Req, object>, callback: grpc.sendUnaryData<object>) => {
    fn(call.request, call).then((response) => callback(null, response), (error: unknown) => callback(authError(error)));
  }) as grpc.UntypedHandleCall;
}

/** Native login uses the existing core email codes and token format. */
export function nativeAuthHandlers(core: CoreApi): Handlers {
  return {
    requestLoginCode: unary<{ email: string }>(async ({ email }, call) => {
      await core.startLogin(email, extractGrpcClientIp(call));
      return {};
    }),
    confirmLoginCode: unary<{ email: string; code: string }>(async ({ email, code }, call) => {
      const { token } = await core.confirmLogin(email, code, extractGrpcClientIp(call));
      return { accessToken: token };
    }),
  };
}
