import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { readDesktopLatestMetadata, sitePage } from '../src/site-page.js';
import type { Db } from '../src/db.js';

describe('desktop latest metadata', () => {
  it('returns safe defaults when env vars are unset', () => {
    const meta = readDesktopLatestMetadata({});
    expect(meta).toEqual({
      version: '0.1.15',
      downloadUrl: '/downloads/GhostTalk_0.1.15_amd64.deb',
      sha256: null,
      notes: null,
      platform: 'linux-deb',
    });
  });

  it('validates custom version, sha256, notes, and download URL', () => {
    const sha = 'a'.repeat(64);
    const meta = readDesktopLatestMetadata({
      DESKTOP_LATEST_VERSION: '0.2.0',
      DESKTOP_LATEST_SHA256: sha.toUpperCase(),
      DESKTOP_LATEST_NOTES: '  Ускорен запуск и добавлен автоперезапуск  ',
    });
    expect(meta).toEqual({
      version: '0.2.0',
      downloadUrl: '/downloads/GhostTalk_0.2.0_amd64.deb',
      sha256: sha,
      notes: 'Ускорен запуск и добавлен автоперезапуск',
      platform: 'linux-deb',
    });
  });

  it('rejects malformed version, sha256, and non-https download URL', () => {
    const meta = readDesktopLatestMetadata({
      DESKTOP_LATEST_VERSION: 'not-a-semver',
      DESKTOP_LATEST_DOWNLOAD_URL: 'javascript:alert(1)',
      DESKTOP_LATEST_SHA256: 'short',
    });
    expect(meta.version).toBe('0.1.15');
    expect(meta.downloadUrl).toBe('/downloads/GhostTalk_0.1.15_amd64.deb');
    expect(meta.sha256).toBeNull();
  });

  it('serves GET /api/public/desktop/latest via sitePagePlugin', async () => {
    const app = Fastify({ logger: false });
    await app.register(sitePage, { db: {} as Db });
    const res = await app.inject({ method: 'GET', url: '/api/public/desktop/latest' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toContain('max-age=300');
    const body = res.json();
    expect(body.platform).toBe('linux-deb');
    expect(typeof body.version).toBe('string');
    expect(body.downloadUrl).toMatch(/^\/downloads\/GhostTalk_/);

    const home = await app.inject({ method: 'GET', url: '/' });
    expect(home.statusCode).toBe(200);
    expect(home.body).toContain('id="cookie-banner"');
    expect(home.body).toContain('id="cookie-banner-accept"');
    await app.close();
  });
});
