import type { Readable } from 'node:stream';

export const LOGIN_CODE_MAX_BYTES = 128;
export const LOGIN_CODE_TIMEOUT_MS = 60_000;

/** Reads a bounded pipe to EOF, never echoing its contents or accepting an interactive terminal. */
export function readLoginCode(input: Readable & { isTTY?: boolean }, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return Promise.reject(new Error('login code input cancelled'));
  if (input.isTTY) return Promise.reject(new Error('login code requires non-TTY stdin'));
  if (input.readableEnded || input.destroyed) {
    input.pause();
    return Promise.reject(new Error('login code input failed'));
  }
  return new Promise((resolve, reject) => {
    let value = Buffer.alloc(0);
    let settled = false;
    const finish = (error?: string, code?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.pause();
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.removeListener('error', onError);
      input.removeListener('close', onError);
      signal?.removeEventListener('abort', onAbort);
      value = Buffer.alloc(0);
      if (error) reject(new Error(error));
      else resolve(code!);
    };
    const onData = (chunk: Buffer | string): void => {
      const length = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
      if (value.length + length > LOGIN_CODE_MAX_BYTES) return finish('invalid login code input');
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      value = Buffer.concat([value, bytes]);
    };
    const onEnd = (): void => {
      const text = value.toString('utf8');
      const code = text.replace(/\r?\n$/, '').trim();
      if (!/^[^\r\n]+(?:\r?\n)?$/.test(text) || !code) return finish('invalid login code input');
      finish(undefined, code);
    };
    const onError = (): void => finish('login code input failed');
    const onAbort = (): void => finish('login code input cancelled');
    const timer = setTimeout(() => finish('login code input timed out'), LOGIN_CODE_TIMEOUT_MS);
    input.once('end', onEnd);
    input.once('error', onError);
    input.once('close', onError);
    input.on('data', onData);
    signal?.addEventListener('abort', onAbort, { once: true });
    input.resume();
    if (signal?.aborted) onAbort();
  });
}
