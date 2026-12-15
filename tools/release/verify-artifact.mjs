import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  MANIFEST_NAME, SIGNATURE_NAME, ReleaseError, artifactDigest, isMain, parseManifest,
  readSmallFile, sourceRelease, trustedPublicKey, verifySignature,
} from './manifest.mjs';

export async function verifyArtifacts({ directory, publicKeyPem, expectedVersion, expectedCommit }) {
  const key = trustedPublicKey(publicKeyPem);
  if (!directory) throw new ReleaseError('DIRECTORY_REQUIRED');
  const [bytes, signature] = await Promise.all([
    readSmallFile(join(directory, MANIFEST_NAME), 64 * 1024, 'MANIFEST_MISSING', 'MANIFEST_INVALID'),
    readSmallFile(join(directory, SIGNATURE_NAME), 128, 'SIGNATURE_MISSING', 'SIGNATURE_INVALID'),
  ]);
  verifySignature(bytes, signature, key);
  const manifest = parseManifest(bytes);
  if (manifest.version !== expectedVersion) throw new ReleaseError('VERSION_MISMATCH');
  if (manifest.commit !== expectedCommit) throw new ReleaseError('COMMIT_MISMATCH');
  for (const artifact of manifest.artifacts) {
    const { sha256 } = await artifactDigest(join(directory, artifact.filename), artifact.bytes);
    if (sha256 !== artifact.sha256) throw new ReleaseError('ARTIFACT_HASH_MISMATCH');
  }
  return manifest;
}

if (isMain(import.meta.url)) {
  let report;
  try {
    const { values } = parseArgs({ options: { directory: { type: 'string' } } });
    const manifest = await verifyArtifacts({
      directory: values.directory ?? process.env.DOWNLOADS_DIR,
      publicKeyPem: process.env.RELEASE_PUBLIC_KEY_PEM,
      ...await sourceRelease(),
    });
    report = { status: 'VERIFIED', version: manifest.version, commit: manifest.commit };
  } catch (error) {
    report = { status: 'INVALID', reason: error instanceof ReleaseError ? error.code : 'VERIFY_FAILED' };
    process.exitCode = 1;
  }
  console.log(JSON.stringify(report));
}
