import { request as requestHttp } from 'node:http';
import { request as requestHttps } from 'node:https';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';

export class PublicError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export function loopback(host: string): boolean {
  const value = host.replace(/^\[|\]$/g, '').toLowerCase();
  return value === 'localhost' || value === '::1' || (isIP(value) === 4 && value.startsWith('127.'));
}

/** Trusted host configuration, never supplied by the renderer. No redirects or credential-bearing URLs. */
export class AccountApi {
  private readonly base: URL;
  private readonly ca?: Buffer;
  constructor(address: string, caFile?: string) {
    this.base = new URL(address);
    if (this.base.username || this.base.password || this.base.search || this.base.hash
      || this.base.pathname !== '/' || !['http:', 'https:'].includes(this.base.protocol)
      || (this.base.protocol === 'http:' && !loopback(this.base.hostname))) {
      throw new PublicError('configuration', 'Неверная конфигурация сервера.');
    }
    if (caFile) this.ca = readFileSync(caFile);
  }

  get(path: string, token: string, signal: AbortSignal): Promise<unknown> {
    return this.request('GET', path, token, signal);
  }

  getPublic(path: string, signal: AbortSignal): Promise<unknown> {
    return this.request('GET', path, null, signal);
  }

  post(path: string, token: string, signal: AbortSignal, body?: Record<string, unknown>): Promise<unknown> {
    return this.request('POST', path, token, signal, body);
  }

  postPublic(path: string, signal: AbortSignal, body?: Record<string, unknown>): Promise<unknown> {
    return this.request('POST', path, null, signal, body);
  }

  delete(path: string, token: string, signal: AbortSignal): Promise<unknown> {
    return this.request('DELETE', path, token, signal);
  }

  put(path: string, body: Record<string, unknown>, token: string, signal: AbortSignal): Promise<unknown> {
    return this.request('PUT', path, token, signal, body);
  }

  private request(method: 'GET' | 'POST' | 'DELETE' | 'PUT', path: string, token: string | null, signal: AbortSignal, body?: Record<string, unknown>): Promise<unknown> {
    if (token !== null && !token) throw new PublicError('unauthorized', 'Сначала войдите в аккаунт.');
    if (signal.aborted) throw new PublicError('cancelled', 'Операция отменена.');
    const url = new URL(path, this.base);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const request = this.base.protocol === 'https:' ? requestHttps : requestHttp;
      const call = request(url, {
        method, signal, ca: this.ca,
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), accept: 'application/json',
          ...(payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }) },
      }, (response) => {
        let length = 0;
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => {
          length += chunk.length;
          if (length > 4 * 1024 * 1024) { call.destroy(); reject(new PublicError('limit', 'Слишком большой ответ сервера.')); }
          else chunks.push(chunk);
        });
        response.on('error', () => reject(new PublicError('unavailable', 'Соединение с сервером прервано.')));
        response.on('end', () => {
          const status = response.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            reject(new PublicError(
              status === 400 ? 'invalid'
                : status === 401 ? 'unauthorized'
                  : status === 403 ? 'forbidden'
                    : status === 404 ? 'not_found'
                      : status === 409 ? 'conflict'
                        : status === 410 ? 'expired'
                          : 'unavailable',
              status === 400 ? 'Проверьте данные запроса.'
                : status === 401 ? 'Сессия истекла. Войдите снова.'
                  : status === 403 ? 'Нет доступа.'
                    : status === 404 ? 'Запись не найдена.'
                      : status === 409 ? 'Состояние встречи изменилось.'
                        : status === 410 ? 'Срок запроса истёк. Попробуйте снова.'
                          : 'Не удалось выполнить запрос.',
            ));
            return;
          }
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch { reject(new PublicError('protocol', 'Неверный ответ сервера.')); }
        });
      });
      const timeout = setTimeout(() => call.destroy(), 15_000);
      call.once('close', () => clearTimeout(timeout));
      call.on('error', () => reject(new PublicError(signal.aborted ? 'cancelled' : 'unavailable',
        signal.aborted ? 'Операция отменена.' : 'Сервер временно недоступен.')));
      call.end(payload);
    });
  }
}
