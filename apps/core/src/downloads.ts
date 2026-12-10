import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { Transform, type TransformCallback } from 'node:stream';
import type { FastifyPluginAsync } from 'fastify';
import { resolveClientIp } from './rate-limit.js';

const SAFE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const STREAM_CHUNK_BYTES = 64 * 1024;

export interface DownloadsPluginOptions {
  downloadsDir: string;
  maxConcurrent: number;
  maxConcurrentPerIp: number;
  maxBytesPerSec: number;
}

/**
 * Simple token-bucket style Transform stream that paces chunks to `maxBytesPerSec`
 * and cleans up its timer immediately on destroy/abort.
 */
export class BandwidthThrottleStream extends Transform {
  private readonly maxBytesPerSec: number;
  private bytesSent = 0;
  private readonly startedAt = Date.now();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(maxBytesPerSec: number) {
    super({ highWaterMark: STREAM_CHUNK_BYTES });
    this.maxBytesPerSec = Math.max(1_024, Math.floor(maxBytesPerSec));
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.bytesSent += chunk.byteLength;
    const expectedMs = (this.bytesSent / this.maxBytesPerSec) * 1_000;
    const elapsedMs = Date.now() - this.startedAt;
    const delayMs = Math.floor(expectedMs - elapsedMs);
    if (delayMs <= 5) {
      callback(null, chunk);
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      callback(null, chunk);
    }, Math.min(delayMs, 2_000));
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    callback(error);
  }
}

export class DownloadConcurrencyGuard {
  private activeTotal = 0;
  private readonly activePerIp = new Map<string, number>();

  constructor(
    private readonly maxTotal: number,
    private readonly maxPerIp: number,
  ) {}

  acquire(ip: string): (() => void) | null {
    const perIp = this.activePerIp.get(ip) ?? 0;
    if (this.activeTotal >= this.maxTotal || perIp >= this.maxPerIp) {
      return null;
    }
    this.activeTotal += 1;
    this.activePerIp.set(ip, perIp + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeTotal = Math.max(0, this.activeTotal - 1);
      const cur = (this.activePerIp.get(ip) ?? 1) - 1;
      if (cur <= 0) this.activePerIp.delete(ip);
      else this.activePerIp.set(ip, cur);
    };
  }

  get totalActive(): number {
    return this.activeTotal;
  }
}

export function isSafeDownloadFilename(name: string): boolean {
  return SAFE_FILENAME_RE.test(name) && !name.includes('..');
}

export const downloadsPlugin: FastifyPluginAsync<DownloadsPluginOptions> = async (app, opts) => {
  const rootDir = opts.downloadsDir.trim();
  if (!rootDir) return;

  const resolvedRoot = path.resolve(rootDir);
  const guard = new DownloadConcurrencyGuard(opts.maxConcurrent, opts.maxConcurrentPerIp);

  const handler = async (req: { params: { file?: string }; ip: string; headers: Record<string, string | string[] | undefined>; method: string }, reply: {
    code: (n: number) => any;
    header: (k: string, v: string) => any;
    send: (payload?: unknown) => any;
    hijack: () => void;
    raw: NodeJS.EventEmitter & { writeHead: (code: number, headers: Record<string, string>) => void; end: () => void };
  }) => {
    const file = req.params.file ?? '';
    if (!isSafeDownloadFilename(file)) {
      return reply.code(404).send({ error: 'not_found', message: 'Файл не найден.' });
    }
    const target = path.resolve(resolvedRoot, file);
    if (!target.startsWith(`${resolvedRoot}${path.sep}`)) {
      return reply.code(404).send({ error: 'not_found', message: 'Файл не найден.' });
    }

    let stat;
    let realTarget: string;
    try {
      stat = await fs.lstat(target);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return reply.code(404).send({ error: 'not_found', message: 'Файл не найден.' });
      }
      const realRoot = await fs.realpath(resolvedRoot);
      realTarget = await fs.realpath(target);
      if (!realTarget.startsWith(`${realRoot}${path.sep}`)) {
        return reply.code(404).send({ error: 'not_found', message: 'Файл не найден.' });
      }
    } catch {
      return reply.code(404).send({ error: 'not_found', message: 'Файл не найден.' });
    }

    reply
      .header('Content-Type', 'application/octet-stream')
      .header('Content-Length', String(stat.size))
      .header('Content-Disposition', `attachment; filename="${file}"`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'public, max-age=3600');

    if (req.method === 'HEAD') {
      reply.hijack();
      reply.raw.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(stat.size),
        'Content-Disposition': `attachment; filename="${file}"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'public, max-age=3600',
      });
      reply.raw.end();
      return reply;
    }

    const clientIp = resolveClientIp(req.ip, req.headers['x-forwarded-for']);
    const release = guard.acquire(clientIp);
    if (!release) {
      reply.header('Retry-After', '10');
      return reply.code(429).send({
        error: 'download_busy',
        message: 'Слишком много одновременных загрузок. Попробуйте позже.',
      });
    }

    const fileStream = createReadStream(realTarget, { highWaterMark: STREAM_CHUNK_BYTES });
    const throttle = new BandwidthThrottleStream(opts.maxBytesPerSec);
    const cleanup = () => {
      release();
      if (!fileStream.destroyed) fileStream.destroy();
      if (!throttle.destroyed) throttle.destroy();
    };
    fileStream.once('error', cleanup);
    throttle.once('close', release);
    throttle.once('finish', release);
    throttle.once('error', cleanup);
    reply.raw.once('close', cleanup);

    return reply.send(fileStream.pipe(throttle));
  };

  app.get<{ Params: { file: string } }>('/downloads/:file', { logLevel: 'warn' }, handler as any);
};
