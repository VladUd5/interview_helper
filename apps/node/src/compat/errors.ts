import * as grpc from '@grpc/grpc-js';
import { CoreError } from '@ia/shared';

export function grpcError(code: grpc.status, text: string): grpc.ServiceError {
  return Object.assign(new Error(text), {
    code,
    details: text,
    metadata: new grpc.Metadata(),
  }) as grpc.ServiceError;
}

/** Maps core errors to what the client shows; texts never contain a colon. */
export function toGrpcError(err: unknown): grpc.ServiceError {
  if (err instanceof CoreError) {
    switch (err.code) {
      case 'not_allowed':
      case 'access_denied':
        return grpcError(grpc.status.PERMISSION_DENIED, 'Доступ закрыт. Почта не в списке разрешённых');
      case 'code_already_sent':
        return grpcError(grpc.status.ALREADY_EXISTS, 'Код уже отправлен');
      case 'invalid_code':
        return grpcError(grpc.status.INVALID_ARGUMENT, 'Неверный код');
      case 'unavailable':
        return grpcError(grpc.status.UNAVAILABLE, 'Сервер временно недоступен');
      default:
        return grpcError(grpc.status.INTERNAL, 'Внутренняя ошибка');
    }
  }
  const e = err as { code?: unknown; details?: unknown } | null;
  if (e && typeof e.code === 'number' && typeof e.details === 'string' && err instanceof Error) {
    return err as grpc.ServiceError; // already a grpc error raised by a handler
  }
  return grpcError(grpc.status.INTERNAL, 'Внутренняя ошибка');
}
