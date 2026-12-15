import * as grpc from '@grpc/grpc-js';
import pino, { type Logger } from 'pino';
import { CoreError } from '@ia/shared';
import { EngineError } from '../engine/engine.js';

export function grpcError(code: grpc.status, text: string): grpc.ServiceError {
  return Object.assign(new Error(text), {
    code,
    details: text,
    metadata: new grpc.Metadata(),
  }) as grpc.ServiceError;
}

let errorLog: Logger = pino({ level: 'silent' });
/** Logger for errors that have no mapping (they become status 13); set once at startup. */
export function setErrorLogger(log: Logger): void { errorLog = log; }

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
      case 'invalid':
        return grpcError(grpc.status.INVALID_ARGUMENT, err.message !== err.code ? err.message : 'Неверное значение');
      case 'unavailable':
        return grpcError(grpc.status.UNAVAILABLE, 'Сервер временно недоступен');
      default:
        return grpcError(grpc.status.INTERNAL, 'Внутренняя ошибка');
    }
  }
  if (err instanceof EngineError) {
    switch (err.code) {
      case 'upgrade_required':
        return grpcError(grpc.status.PERMISSION_DENIED, 'Обновите приложение GhostTalk');
      case 'session_not_active':
        return grpcError(grpc.status.FAILED_PRECONDITION, 'Session is not active');
      case 'limit':
        return grpcError(grpc.status.RESOURCE_EXHAUSTED, err.message !== err.code ? err.message : 'Достигнут предел встреч на сервере (limit)');
      case 'access_denied':
        return grpcError(grpc.status.PERMISSION_DENIED, 'Доступ закрыт. Почта не в списке разрешённых');
      case 'access_unavailable':
        return grpcError(grpc.status.UNAVAILABLE, 'Сервер временно недоступен');
      case 'bad_request':
        return grpcError(grpc.status.INVALID_ARGUMENT, err.message !== err.code ? err.message : 'Неверный запрос');
      case 'restarting':
        return grpcError(grpc.status.UNAVAILABLE, 'Сервер перезапускается');
    }
  }
  const e = err as { code?: unknown; details?: unknown } | null;
  if (e && typeof e.code === 'number' && typeof e.details === 'string' && err instanceof Error) {
    return err as grpc.ServiceError; // already a grpc error raised by a handler
  }
  const unexpected = err instanceof Error ? err : new Error(String(err));
  const errCode = typeof (err as { code?: unknown } | null)?.code === 'string'
    ? (err as { code: string }).code
    : undefined;
  errorLog.warn({ errName: unexpected.name, ...(errCode ? { errCode } : {}) }, 'unexpected error in handler');
  return grpcError(grpc.status.INTERNAL, 'Внутренняя ошибка');
}
