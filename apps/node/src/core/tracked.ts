import { CoreError, type CoreApi } from '@ia/shared';

export type CoreState = 'ok' | 'down';

/** CoreApi that remembers whether the last call reached the core: a CoreError other than `unavailable` still means it answered. */
export function trackCore(core: CoreApi): { core: CoreApi; state(): CoreState } {
  let state: CoreState = 'ok';
  const wrapped = new Proxy(core, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (typeof value !== 'function') return value;
      return async (...args: unknown[]) => {
        try {
          const result = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          state = 'ok';
          return result;
        } catch (e) {
          state = e instanceof CoreError && e.code !== 'unavailable' ? 'ok' : 'down';
          throw e;
        }
      };
    },
  });
  return { core: wrapped, state: () => state };
}
