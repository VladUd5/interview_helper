import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MANIFEST_NAME = 'release-manifest.json';
export const SIGNATURE_NAME = 'release-manifest.sig';
export const PLATFORMS = Object.freeze({ linux: 'deb' });
export const SHA256 = /^[0-9a-f]{64}$/;
const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const COMMIT = /^[0-9a-f]{40}$/;
const REPO = fileURLToPath(new URL('../../', import.meta.url));

export class ReleaseError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function jsonRecord(bytes, code) {
  try {
    const value = JSON.parse(bytes.toString('utf8'));
    if (isRecord(value)) return value;
  } catch {
    // Parse failures are reported without echoing the input.
  }
  throw new ReleaseError(code);
}

async function openRegular(path, missingCode) {
  // Do not follow symlinks in an operator-supplied download directory.
  let handle;
  try {
    const original = await lstat(path);
    if (!original.isFile()) throw new ReleaseError(missingCode);
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.ino !== original.ino || stat.dev !== original.dev) {
      throw new ReleaseError(missingCode);
    }
    return { handle, stat };
  } catch {
    await handle?.close();
    throw new ReleaseError(missingCode);
  }
}

export async function readSmallFile(path, maxBytes, missingCode, invalidCode) {
  const { handle, stat } = await openRegular(path, missingCode);
  try {
    if (stat.size > maxBytes) throw new ReleaseError(invalidCode);
    const buffer = Buffer.alloc(maxBytes + 1);
    let size = 0;
    while (size <= maxBytes) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    if (size > maxBytes) throw new ReleaseError(invalidCode);
    return buffer.subarray(0, size);
  } finally {
    await handle.close();
  }
}

export function artifactFilename(version, platform) {
  return `GhostTalk_${version}_${platform}_x64.${PLATFORMS[platform]}`;
}

export function parseManifest(bytes) {
  const manifest = jsonRecord(bytes, 'MANIFEST_INVALID');
  const { schemaVersion, version, commit, artifacts } = manifest;
  const requiredPlatforms = Object.keys(PLATFORMS);
  if (schemaVersion !== 1 || typeof version !== 'string' || !VERSION.test(version)
      || typeof commit !== 'string' || !COMMIT.test(commit)
      || !Array.isArray(artifacts) || artifacts.length !== requiredPlatforms.length) {
    throw new ReleaseError('MANIFEST_INVALID');
  }
  const seen = new Set();
  for (const artifact of artifacts) {
    if (!isRecord(artifact) || !requiredPlatforms.includes(artifact.platform) || seen.has(artifact.platform)
        || artifact.arch !== 'x64' || artifact.filename !== artifactFilename(version, artifact.platform)
        || !Number.isSafeInteger(artifact.bytes) || artifact.bytes < 1
        || typeof artifact.sha256 !== 'string' || !SHA256.test(artifact.sha256)
        || artifact.validation !== 'approved') {
      throw new ReleaseError('MANIFEST_INVALID');
    }
    seen.add(artifact.platform);
  }
  return manifest;
}

export async function artifactDigest(path, expectedSize) {
  const { handle, stat } = await openRegular(path, 'ARTIFACT_MISSING');
  try {
    if (stat.size < 1 || (expectedSize !== undefined && stat.size !== expectedSize)) {
      throw new ReleaseError('ARTIFACT_SIZE_MISMATCH');
    }
    let bytes = 0;
    const hash = createHash('sha256');
    // Bound reads by the initially observed file size.
    for await (const chunk of handle.createReadStream({ autoClose: false, end: stat.size - 1 })) {
      hash.update(chunk);
      bytes += chunk.length;
    }
    const after = await handle.stat();
    if (bytes !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) {
      throw new ReleaseError('ARTIFACT_CHANGED');
    }
    return { bytes, sha256: hash.digest('hex') };
  } finally {
    await handle.close();
  }
}

export function trustedPublicKey(pem) {
  if (typeof pem === 'string' && pem.trim().startsWith('-----BEGIN PUBLIC KEY-----')) {
    try {
      const key = createPublicKey(pem);
      if (key.asymmetricKeyType === 'ed25519') return key;
    } catch {
      // Do not echo configuration supplied by the operator.
    }
  }
  throw new ReleaseError('PUBLIC_KEY_INVALID');
}

export function verifySignature(bytes, signatureFile, key) {
  const base64 = signatureFile.toString('utf8');
  const signature = Buffer.from(base64, 'base64');
  const canonical = signature.toString('base64');
  if (signature.length !== 64 || ![canonical, canonical + '\n', canonical + '\r\n'].includes(base64)
      || !verify(null, bytes, key, signature)) throw new ReleaseError('SIGNATURE_INVALID');
}

function git(args) {
  try {
    return execFileSync('git', args, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    throw new ReleaseError('CHECKOUT_INVALID');
  }
}

export function assertCleanTrackedCheckout() {
  if (git(['status', '--porcelain', '--untracked-files=no'])) throw new ReleaseError('CHECKOUT_DIRTY');
}

function packageVersion(toml, header) {
  const lines = toml.split(header)[1]?.split(/^\[/m, 1)[0];
  return lines?.match(/^version\s*=\s*"([^"]+)"\s*$/m)?.[1];
}

export async function sourceRelease() {
  const directory = join(REPO, 'apps', 'desktop');
  const [tauri, cargo, lock] = await Promise.all([
    readFile(join(directory, 'tauri.conf.json'), 'utf8'),
    readFile(join(directory, 'Cargo.toml'), 'utf8'),
    readFile(join(directory, 'Cargo.lock'), 'utf8'),
  ]);
  const version = jsonRecord(tauri, 'SOURCE_VERSION_INVALID').version;
  const locked = lock.split('[[package]]').find((entry) => /^name = "replika"$/m.test(entry));
  if (typeof version !== 'string' || !VERSION.test(version)
      || version !== packageVersion(cargo, '[package]')
      || version !== locked?.match(/^version = "([^"]+)"$/m)?.[1]) {
    throw new ReleaseError('SOURCE_VERSION_INVALID');
  }
  const commit = git(['rev-parse', 'HEAD']);
  if (!COMMIT.test(commit)) throw new ReleaseError('CHECKOUT_INVALID');
  return { expectedVersion: version, expectedCommit: commit };
}

export function isMain(metaUrl) {
  return process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === metaUrl;
}
