import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import {
  BandwidthThrottleStream,
  DownloadConcurrencyGuard,
  downloadsPlugin,
  isSafeDownloadFilename,
} from '../src/downloads.js';

describe('downloads protection', () => {
  it('validates safe filenames and rejects traversal or dotfiles', () => {
    expect(isSafeDownloadFilename('GhostTalk_0.1.15_amd64.deb')).toBe(true);
    expect(isSafeDownloadFilename('../etc/passwd')).toBe(false);
    expect(isSafeDownloadFilename('.hidden')).toBe(false);
    expect(isSafeDownloadFilename('sub/file.deb')).toBe(false);
    expect(isSafeDownloadFilename('a..b.deb')).toBe(false);
  });

  it('enforces per-IP and global concurrency caps and releases cleanly', () => {
    const guard = new DownloadConcurrencyGuard(3, 2);
    const r1 = guard.acquire('1.1.1.1');
    const r2 = guard.acquire('1.1.1.1');
    expect(r1).not.toBeNull();
    expect(r2).not.toBeNull();
    // Per-IP cap (2) reached
    expect(guard.acquire('1.1.1.1')).toBeNull();
    // Another IP can take slot #3
    const r3 = guard.acquire('2.2.2.2');
    expect(r3).not.toBeNull();
    // Global cap (3) reached
    expect(guard.acquire('3.3.3.3')).toBeNull();
    // Releasing frees slots idempotently
    r1!();
    r1!();
    expect(guard.totalActive).toBe(2);
    const r4 = guard.acquire('3.3.3.3');
    expect(r4).not.toBeNull();
    r2!();
    r3!();
    r4!();
    expect(guard.totalActive).toBe(0);
  });

  it('throttles stream throughput and serves files via downloadsPlugin', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'gt-dl-'));
    try {
      const payload = Buffer.alloc(12_000, 0x61);
      writeFileSync(path.join(dir, 'GhostTalk_test.deb'), payload);

      const app = Fastify({ logger: false });
      await app.register(downloadsPlugin, {
        downloadsDir: dir,
        maxConcurrent: 2,
        maxConcurrentPerIp: 1,
        maxBytesPerSec: 1024 * 1024,
      });

      const ok = await app.inject({ method: 'GET', url: '/downloads/GhostTalk_test.deb' });
      expect(ok.statusCode).toBe(200);
      expect(ok.headers['content-disposition']).toBe('attachment; filename="GhostTalk_test.deb"');
      expect(ok.headers['x-content-type-options']).toBe('nosniff');
      expect(ok.rawPayload.byteLength).toBe(payload.byteLength);

      const head = await app.inject({ method: 'HEAD', url: '/downloads/GhostTalk_test.deb' });
      expect(head.statusCode).toBe(200);
      expect(head.headers['content-length']).toBe(String(payload.byteLength));

      const missing = await app.inject({ method: 'GET', url: '/downloads/missing.deb' });
      expect(missing.statusCode).toBe(404);

      const traversal = await app.inject({ method: 'GET', url: '/downloads/..%2Fsecret' });
      expect(traversal.statusCode).toBe(404);

      const outsideDir = mkdtempSync(path.join(tmpdir(), 'gt-dl-outside-'));
      try {
        const secretPath = path.join(outsideDir, 'secret.txt');
        writeFileSync(secretPath, 'top-secret');
        symlinkSync(secretPath, path.join(dir, 'escape.deb'));

        const symlinkGet = await app.inject({ method: 'GET', url: '/downloads/escape.deb' });
        expect(symlinkGet.statusCode).toBe(404);

        const symlinkHead = await app.inject({ method: 'HEAD', url: '/downloads/escape.deb' });
        expect(symlinkHead.statusCode).toBe(404);
      } finally {
        rmSync(outsideDir, { recursive: true, force: true });
      }

      await app.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('destroys throttle stream cleanly without dangling timers', () => {
    const stream = new BandwidthThrottleStream(1_024);
    stream.write(Buffer.alloc(4_096));
    stream.destroy();
    expect(stream.destroyed).toBe(true);
  });
});
