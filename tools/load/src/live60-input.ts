import type { Readable } from 'node:stream';

export const LIVE60_MEETINGS = 30;
export const LIVE60_SECONDS = 120;
export const CREDENTIALS_MAX_BYTES = 64 * 1024;
export const CREDENTIALS_TIMEOUT_MS = 60_000;
export interface Live60Credential { email: string; code: string }
export class Live60InputError extends Error {
  constructor() { super('Некорректные параметры, WAV или credentials'); }
}

export function validateCredentials(value: unknown, expectedCount?: number): Live60Credential[] {
  if (!Array.isArray(value) || !value.length || value.length > LIVE60_MEETINGS || (expectedCount !== undefined && value.length !== expectedCount)) throw new Live60InputError();
  const seen = new Set<string>();
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object') throw new Live60InputError();
    const { email, code } = entry as Record<string, unknown>;
    if (typeof email !== 'string' || typeof code !== 'string' || !code.trim()) throw new Live60InputError();
    const normalized = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+$/.test(normalized) || seen.has(normalized)) throw new Live60InputError();
    seen.add(normalized);
    return { email: normalized, code: code.trim() };
  });
}

/** A bounded noninteractive pipe, read through EOF; errors never include input. */
export function readLive60Credentials(input: Readable & { isTTY?: boolean }, expectedCount = LIVE60_MEETINGS): Promise<Live60Credential[]> {
  if (input.isTTY || input.destroyed || input.readableEnded) return Promise.reject(new Live60InputError());
  return new Promise((resolve, reject) => {
    let bytes = Buffer.alloc(0);
    let settled = false;
    const finish = (credentials?: Live60Credential[]): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.pause();
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.removeListener('error', onError);
      input.removeListener('close', onError);
      bytes.fill(0);
      bytes = Buffer.alloc(0);
      if (credentials) resolve(credentials); else reject(new Live60InputError());
    };
    const onError = (): void => finish();
    const onData = (chunk: Buffer | string): void => {
      const length = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
      if (bytes.length + length > CREDENTIALS_MAX_BYTES) return finish();
      const previous = bytes;
      bytes = Buffer.concat([previous, typeof chunk === 'string' ? Buffer.from(chunk) : chunk]);
      previous.fill(0);
    };
    const onEnd = (): void => {
      try { finish(validateCredentials(JSON.parse(bytes.toString('utf8')), expectedCount)); }
      catch { finish(); }
    };
    const timer = setTimeout(onError, CREDENTIALS_TIMEOUT_MS);
    input.once('error', onError);
    input.once('close', onError);
    input.once('end', onEnd);
    input.on('data', onData);
    input.resume();
  });
}

export function validatePcm(pcm: Buffer): void {
  if (!Buffer.isBuffer(pcm) || pcm.length === 0 || pcm.length % 2 !== 0 || !pcm.some((byte) => byte !== 0)) throw new Live60InputError();
}

/** Strict RIFF parsing: truncated chunks are invalid, not silently shortened. */
export function decodeLive60Wav(wav: Buffer): Buffer {
  const invalid = (): never => { throw new Live60InputError(); };
  if (wav.length < 12 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') return invalid();
  const end = wav.readUInt32LE(4) + 8;
  if (end !== wav.length) return invalid();
  let formatSeen = false;
  let pcm: Buffer | undefined;
  for (let at = 12; at < end;) {
    if (at + 8 > end) return invalid();
    const id = wav.toString('ascii', at, at + 4);
    const size = wav.readUInt32LE(at + 4);
    const body = at + 8;
    if (body + size + size % 2 > end) return invalid();
    if (id === 'fmt ') {
      if (formatSeen || size < 16 || wav.readUInt16LE(body) !== 1 || wav.readUInt16LE(body + 2) !== 1 ||
          wav.readUInt32LE(body + 4) !== 16_000 || wav.readUInt32LE(body + 8) !== 32_000 ||
          wav.readUInt16LE(body + 12) !== 2 || wav.readUInt16LE(body + 14) !== 16) return invalid();
      formatSeen = true;
    } else if (id === 'data') {
      if (!formatSeen || pcm) return invalid();
      pcm = wav.subarray(body, body + size);
    }
    at = body + size + size % 2;
  }
  if (!pcm) return invalid();
  validatePcm(pcm);
  return pcm;
}
