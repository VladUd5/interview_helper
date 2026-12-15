import { AsyncLocalStorage } from 'node:async_hooks';

const bearer = new AsyncLocalStorage<string>();

export function withRuntimeBearer<T>(token: string, run: () => T): T {
  return bearer.run(token, run);
}

export function runtimeBearer(): string | undefined {
  return bearer.getStore();
}

export function bearerHeaders(token = runtimeBearer()): Record<string, string> {
  return token ? { authorization: `Bearer ${token}` } : {};
}
