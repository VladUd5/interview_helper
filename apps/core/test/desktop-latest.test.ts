import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DesktopRelease, desktopReleaseConfig } from '../src/desktop-release.js';
import { downloadsPlugin } from '../src/downloads.js';
import { sitePage } from '../src/site-page.js';
import type { Db } from '../src/db.js';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const version = '1.2.3';
const commit = 'f'.repeat(40);
const bytes = Buffer.from('local package fixture');
const sha256 = createHash('sha256').update(bytes).digest('hex');
const env = { DESKTOP_LATEST_VERSION: version, DESKTOP_LATEST_SHA256: sha256,
  DESKTOP_LATEST_DOWNLOAD_URL: 'https://not-accepted.invalid/redirect' };
const signed = { ...env, RELEASE_PUBLIC_KEY_PEM: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  RELEASE_BUILD_COMMIT: commit };
const filename = 'GhostTalk_1.2.3_linux_x64.deb';
const beta = 'GhostTalk_1.2.3_amd64.deb';
let root: string;
let app: ReturnType<typeof Fastify>;

async function serve(config: NodeJS.ProcessEnv, commercial = false) {
  const release = new DesktopRelease(root, desktopReleaseConfig(config), commercial);
  await app.register(sitePage, { db: {} as Db, release });
  await app.register(downloadsPlugin, { downloadsDir: root, release,
    maxConcurrent: 3, maxConcurrentPerIp: 2, maxBytesPerSec: 50_000 });
}

async function manifest(modify: Record<string, unknown> = {}) {
  const data = Buffer.from(JSON.stringify({ schemaVersion: 1, commit, version, artifacts: [{
    filename, platform: 'linux', arch: 'x64', validation: 'approved', bytes: bytes.length, sha256, ...modify,
  }] }));
  await writeFile(join(root, 'release-manifest.json'), data);
  await writeFile(join(root, 'release-manifest.sig'), sign(null, data, privateKey).toString('base64') + '\n');
}

describe('Linux release publication', () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'gt-publish-'));
    app = Fastify({ logger: false });
  });
  afterEach(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });

  it('does not advertise a missing package or redirect to an arbitrary URL', async () => {
    await serve(env);
    expect((await app.inject('/api/public/desktop/latest')).json()).toEqual({ available: false, platform: 'linux-deb' });
    const home = await app.inject('/');
    expect(home.statusCode).toBe(200);
    expect(home.headers['content-security-policy']).toContain("script-src 'self'");
    expect(home.body).toContain('id="cookie-banner"');
    expect(home.body).toContain('id="cookie-banner-accept"');
    expect(home.body).toContain('/assets/mascot.webp');
    expect(home.body).toContain('/assets/focus-0.webp');
    expect(home.body).not.toContain('href="/downloads/');
    expect(home.body).not.toContain('not-accepted.invalid');
    expect(home.body).not.toContain('₽');
    for (const url of ['/download', '/pricing', '/privacy', '/terms', '/refunds',
      '/assets/ghosttalk-avatar.jpg', '/assets/focus-2.webp', '/site/app.js', '/site/style.css']) {
      expect((await app.inject(url)).statusCode).toBe(200);
    }
  });

  it('only serves the actual pinned beta, with matching metadata, size, command, GET and HEAD', async () => {
    await serve(env);
    await writeFile(join(root, beta), bytes);
    await writeFile(join(root, 'another.deb'), bytes);
    const record = (await app.inject('/api/public/desktop/latest')).json();
    expect(record).toMatchObject({ available: true, version, signed: false, platform: 'linux-deb', sha256,
      downloadUrl: '/downloads/' + beta, bytes: bytes.length });
    const home = await app.inject('/');
    expect(home.body).toContain('sudo apt install ./' + beta);
    expect(home.body).toContain(sha256);
    expect((await app.inject(record.downloadUrl)).rawPayload).toEqual(bytes);
    expect((await app.inject({ method: 'HEAD', url: record.downloadUrl })).headers['content-length']).toBe(String(bytes.length));
    expect((await app.inject('/downloads/another.deb')).statusCode).toBe(404);
    await writeFile(join(root, beta), Buffer.alloc(bytes.length, 1));
    expect((await app.inject(record.downloadUrl)).statusCode).toBe(404);
    expect((await app.inject('/api/public/desktop/latest')).json().available).toBe(false);
  });

  it('requires the trusted signature, approved Linux entry, exact version, commit and file bytes', async () => {
    await serve(signed, true);
    await writeFile(join(root, filename), bytes);
    await writeFile(join(root, beta), bytes);
    await manifest();
    const latest = async () => (await app.inject('/api/public/desktop/latest')).json();
    expect(await latest()).toMatchObject({ available: true, version, signed: true, sha256, filename });
    expect((await app.inject('/downloads/' + filename)).rawPayload).toEqual(bytes);
    for (const name of [beta, 'release-manifest.json', 'release-manifest.sig']) {
      expect((await app.inject('/downloads/' + name)).statusCode).toBe(404);
    }
    expect(await new DesktopRelease(root, desktopReleaseConfig({ ...signed, RELEASE_BUILD_COMMIT: '1'.repeat(40) }), true).current()).toBeNull();
    expect(await new DesktopRelease(root, desktopReleaseConfig({ ...signed, DESKTOP_LATEST_VERSION: '2.0.0' }), true).current()).toBeNull();
    await writeFile(join(root, 'release-manifest.sig'), 'tampered');
    expect((await latest()).available).toBe(false);
    await manifest({ validation: 'candidate' });
    expect((await latest()).available).toBe(false);
    await manifest({ filename: '../' + filename });
    expect((await latest()).available).toBe(false);
    await manifest({ bytes: bytes.length + 1 });
    expect((await latest()).available).toBe(false);
    await manifest();
    await rm(join(root, filename));
    await symlink(join(root, beta), join(root, filename));
    expect((await latest()).available).toBe(false);
    expect((await app.inject('/downloads/' + filename)).statusCode).toBe(404);
  });

  it('never falls back to the beta pin in commercial mode', async () => {
    await serve(env, true);
    await writeFile(join(root, beta), bytes);
    expect((await app.inject('/downloads/' + beta)).statusCode).toBe(404);
  });
});
