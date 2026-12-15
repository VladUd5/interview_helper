import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { validateCoreOrigin } from './core-origin.mjs';
import { nativeEvidenceFailures, readEvidence } from './evidence.mjs';
import {
  MANIFEST_NAME, SIGNATURE_NAME, PLATFORMS, ReleaseError, artifactDigest, assertCleanTrackedCheckout,
  isMain, isRecord, jsonRecord, parseManifest, readSmallFile, sourceRelease, trustedPublicKey,
} from './manifest.mjs';

function operatorKey(privateKeyPem, publicKeyPem) {
  const publicKey = trustedPublicKey(publicKeyPem);
  try {
    const privateKey = createPrivateKey(privateKeyPem);
    if (privateKey.asymmetricKeyType === 'ed25519' && createPublicKey(privateKey).equals(publicKey)) return privateKey;
  } catch {
    // Malformed signing configuration is not logged.
  }
  throw new ReleaseError('SIGNING_KEY_INVALID');
}

export async function signRelease(options) {
  const { directory, evidencePath, publicKeyPem, privateKeyPem, expectedVersion: version, expectedCommit: commit } = options;
  try {
    if (!directory) throw new ReleaseError('DIRECTORY_REQUIRED');
    const origin = validateCoreOrigin(options.coreOrigin);
    const artifacts = [];
    for (const platform of Object.keys(PLATFORMS)) {
      const candidate = jsonRecord(await readSmallFile(join(directory, `candidate-${platform}.json`),
        64 * 1024, 'CANDIDATE_MISSING', 'CANDIDATE_INVALID'), 'CANDIDATE_INVALID');
      if (candidate.schemaVersion !== 1 || candidate.version !== version || candidate.commit !== commit
          || candidate.origin !== origin || !isRecord(candidate.artifact) || candidate.artifact.platform !== platform) {
        throw new ReleaseError('CANDIDATE_INVALID');
      }
      const { arch, filename, bytes, sha256 } = candidate.artifact;
      artifacts.push({ platform, arch, filename, bytes, sha256, validation: 'approved' });
    }
    const content = Buffer.from(JSON.stringify({ schemaVersion: 1, version, commit, artifacts }, null, 2) + '\n');
    const manifest = parseManifest(content);
    const evidence = await readEvidence(evidencePath);
    const failures = nativeEvidenceFailures(evidence, manifest, options.now ?? new Date());
    if (failures.length) return { status: 'NO_GO', failures };
    for (const artifact of artifacts) {
      if ((await artifactDigest(join(directory, artifact.filename), artifact.bytes)).sha256 !== artifact.sha256) {
        throw new ReleaseError('ARTIFACT_HASH_MISMATCH');
      }
    }
    const key = operatorKey(privateKeyPem, publicKeyPem);
    const signature = sign(null, content, key).toString('base64') + '\n';
    const signaturePath = join(directory, SIGNATURE_NAME);
    // On an isolated candidate directory the manifest is the last file published.
    await writeFile(signaturePath, signature, { flag: 'wx' });
    try {
      await writeFile(join(directory, MANIFEST_NAME), content, { flag: 'wx' });
    } catch (error) {
      await unlink(signaturePath);
      throw error;
    }
    return { status: 'SIGNED', commit, version };
  } catch (error) {
    return { status: 'NO_GO', failures: [error instanceof ReleaseError ? error.code : 'SIGNING_FAILED'] };
  }
}

if (isMain(import.meta.url)) {
  let report;
  try {
    const { values } = parseArgs({ options: { directory: { type: 'string' }, evidence: { type: 'string' } } });
    assertCleanTrackedCheckout();
    report = await signRelease({
      directory: values.directory,
      evidencePath: values.evidence,
      coreOrigin: process.env.RELEASE_CORE_ORIGIN,
      publicKeyPem: process.env.RELEASE_PUBLIC_KEY_PEM,
      privateKeyPem: process.env.RELEASE_PRIVATE_KEY_PEM,
      ...await sourceRelease(),
    });
  } catch (error) {
    report = { status: 'NO_GO', failures: [error instanceof ReleaseError ? error.code : 'SIGNING_FAILED'] };
  }
  console.log(JSON.stringify(report));
  if (report.status !== 'SIGNED') process.exitCode = 1;
}
