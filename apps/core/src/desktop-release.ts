import { createHash, createPublicKey, verify } from 'node:crypto';
import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const sha256 = /^[a-f0-9]{64}$/;
const manifest = z.object({
  schemaVersion: z.literal(1), version: z.string().max(48).regex(semver),
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  artifacts: z.tuple([z.object({
    validation: z.literal('approved'), platform: z.literal('linux'), arch: z.literal('x64'),
    filename: z.string(), bytes: z.number().int().positive().safe(), sha256: z.string().regex(sha256),
  }).strict()]),
}).strict();

export interface DesktopReleaseConfig {
  publicKey: string;
  buildCommit: string;
  version: string;
  betaSha256: string;
  notes: string | null;
}
export function desktopReleaseConfig(env: NodeJS.ProcessEnv): DesktopReleaseConfig {
  return {
    publicKey: (env.RELEASE_PUBLIC_KEY_PEM ?? '').trim().replaceAll('\\n', '\n'),
    buildCommit: env.RELEASE_BUILD_COMMIT?.trim() ?? '',
    version: env.DESKTOP_LATEST_VERSION?.trim() ?? '',
    betaSha256: env.DESKTOP_LATEST_SHA256?.trim().toLowerCase() ?? '',
    notes: env.DESKTOP_LATEST_NOTES?.trim().slice(0, 500) || null,
  };
}

export interface DesktopDownload {
  version: string;
  platform: 'linux-deb';
  downloadUrl: string;
  filename: string;
  signed: boolean;
  bytes: number;
  sha256: string;
  notes: string | null;
}

export async function openDownload(path: string): Promise<FileHandle> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw new Error('not a file');
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

async function readBounded(path: string, max: number) {
  const handle = await openDownload(path);
  try {
    if ((await handle.stat()).size > max) throw new Error('metadata too large');
    const bytes = Buffer.alloc(max + 1);
    const result = await handle.read(bytes, 0, max + 1, 0);
    if (result.bytesRead > max) throw new Error('metadata too large');
    return bytes.subarray(0, result.bytesRead);
  } finally { await handle.close(); }
}

// Verify the same open descriptor used by the response. The directory is a
// read-only mount; operators publish by rename, never by writing in-place.
export class DesktopRelease {
  private cached?: { stamp: string; hash: Promise<string> };

  constructor(private root: string, private config: DesktopReleaseConfig, private requireSignature: boolean) {}

  private async approved() {
    const { publicKey, buildCommit, version, betaSha256 } = this.config;
    if (!this.root || !semver.test(version) || version.length > 48) return;
    if (!this.requireSignature && !publicKey && !buildCommit) {
      // Legacy beta only: a pinned digest is still required, never infer the
      // newest file from a directory listing or accept a caller-supplied URL.
      if (!sha256.test(betaSha256)) return;
      return { version, signed: false, filename: 'GhostTalk_' + version + '_amd64.deb',
        sha256: betaSha256, bytes: undefined };
    }
    if (!publicKey.startsWith('-----BEGIN PUBLIC KEY-----') || !buildCommit) return;
    const key = createPublicKey(publicKey);
    if (key.asymmetricKeyType !== 'ed25519') return;
    const [bytes, raw] = await Promise.all([
      readBounded(join(this.root, 'release-manifest.json'), 16_384),
      readBounded(join(this.root, 'release-manifest.sig'), 128),
    ]);
    const signature = Buffer.from(raw.toString('utf8'), 'base64');
    if (signature.length !== 64 || signature.toString('base64') !== raw.toString('utf8').replace(/\r?\n$/, '')
        || !verify(null, bytes, key, signature)) return;
    const release = manifest.parse(JSON.parse(bytes.toString('utf8')));
    const artifact = release.artifacts[0];
    if (release.version !== version || release.commit !== buildCommit
        || artifact.filename !== 'GhostTalk_' + version + '_linux_x64.deb') return;
    return { ...artifact, version, signed: true };
  }

  async current(file?: { handle: FileHandle; name: string }): Promise<DesktopDownload | null> {
    let owned: FileHandle | undefined;
    try {
      const approved = await this.approved();
      if (!approved || (file && file.name !== approved.filename)) return null;
      const handle = file?.handle ?? (owned = await openDownload(join(this.root, approved.filename)));
      const metadata = await handle.stat({ bigint: true });
      const size = Number(metadata.size);
      if (!metadata.isFile() || !Number.isSafeInteger(size) || size < 1
          || (approved.bytes !== undefined && approved.bytes !== size)) return null;
      const stamp = [metadata.dev, metadata.ino, metadata.size, metadata.mtimeNs, metadata.ctimeNs].join(':');
      if (this.cached?.stamp !== stamp) {
        const hash = async () => {
          const digest = createHash('sha256');
          for await (const chunk of handle.createReadStream({ start: 0, end: size - 1, autoClose: false })) digest.update(chunk);
          return digest.digest('hex');
        };
        this.cached = { stamp, hash: hash() };
      }
      const digest = await this.cached.hash;
      const after = await handle.stat({ bigint: true });
      if (digest !== approved.sha256 || after.size !== metadata.size || after.ctimeNs !== metadata.ctimeNs) return null;
      return { platform: 'linux-deb', filename: approved.filename, version: approved.version,
        signed: approved.signed, notes: this.config.notes, bytes: size, sha256: digest,
        downloadUrl: '/downloads/' + approved.filename };
    } catch {
      this.cached = undefined;
      return null;
    } finally { await owned?.close(); }
  }
}
