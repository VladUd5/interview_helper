import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
// @ts-expect-error The release CLI deliberately runs JavaScript without a build.
import { checkRelease } from '../check-release.mjs';
// @ts-expect-error The artifact verifier runs without a build.
import { verifyArtifacts } from '../verify-artifact.mjs';
// @ts-expect-error The signer runs without a build.
import { signRelease } from '../sign-release.mjs';


const now = new Date('2026-12-12T08:00:00.000Z');
const date = '2026-12-11T12:00:00.000Z';
const version = '0.1.16';
const commit = 'a'.repeat(40);
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const pem = publicKey.export({ format: 'pem', type: 'spki' }).toString();

function sha256(bytes: string) { return createHash('sha256').update(bytes).digest('hex'); }
function artifact(platform: 'linux', bytes: string) {
  const extension = 'deb';
  return {
    platform, arch: 'x64', filename: `GhostTalk_${version}_${platform}_x64.${extension}`,
    sha256: sha256(bytes), bytes: Buffer.byteLength(bytes), validation: 'approved',
  };
}
const linux = artifact('linux', 'local deb fixture');
let dir: string;
let evidencePath: string;

function manifest() { return { schemaVersion: 1, version, commit, artifacts: [{ ...linux }] }; }
async function writeManifest(value: ReturnType<typeof manifest>) {
  const bytes = JSON.stringify(value);
  await writeFile(join(dir, 'release-manifest.json'), bytes);
  await writeFile(join(dir, 'release-manifest.sig'), sign(null, Buffer.from(bytes), privateKey).toString('base64') + '\n');
}
function native(os: string, baseline: string) {
  return {
    os, arch: 'x64', baseline, freshInstall: true, upgrade: true, uninstallReinstall: true,
    loginRecovery: true, audioPermissions: true, dualChannel: true, screenshotAuthorization: true,
    startEndHistoryExport: true, providerFailureUi: true,
  };
}
const routes = ['speech-microphone', 'speech-system', 'text', 'vision', 'review', 'practice'] as const;
function gate(measurements: object) { return { status: 'pass', date, reference: 'local-fixture-record', measurements }; }
function evidence() {
  return {
    schemaVersion: 1, environment: 'test', commit,
    artifacts: { linux: linux.sha256 },
    checks: {
      'database': gate({ freshInstall: true, upgrade: true, pgvector: true, migrations: true }),
      'backup-restore': gate({ isolated: true, database: true, files: true, sampledRecords: 5, mismatches: 0 }),
      'queue-recovery': gate({ bounded: true, recoveredJobs: 2, lostJobs: 0 }),
      'proxy': gate({ tls: true, requestLimits: true }),
      'secrets': gate({ permissionCheck: true, rotation: true }),
      'provider-config': gate({ approved: true, noTestProviders: true, costBudget: true, enabledRoutes: [...routes] }),
      'provider-smoke': gate({ routes: routes.map((kind) => ({
        id: kind, kind, samples: 30, errorCount: 1, p95Ms: kind.startsWith('speech-') ? 3000 : 10000,
        coldSamples: 5, warmSamples: 25,
      })) }),
      'worker': gate({ compatible: true, actualReviewModel: true, actualPracticeModel: true }),
      'smtp': gate({ delivered: true }),
      'payment': gate({ merchantVerified: true, sandboxCharge: true, sandboxRefund: true, liveRequired: false }),
      'staging': gate({ deployment: true, rollback: true, downloadsMatch: true }),
      'operator': gate({ market: true, merchant: true, pricing: true, legal: true, retention: true, refund: true, receipts: true, support: true, slo: true }),
      'native-linux': gate(native('Linux X11 x64 fixture', '0.1.15')),
    },
  };
}
async function writeEvidence(value = evidence()) { await writeFile(evidencePath, JSON.stringify(value)); }
const verifyOptions = () => ({ directory: dir, publicKeyPem: pem, expectedVersion: version, expectedCommit: commit });
const checkOptions = () => ({ ...verifyOptions(), evidencePath, now, test: true });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ghosttalk-release-'));
  evidencePath = join(dir, 'evidence.json');
  await writeFile(join(dir, linux.filename), 'local deb fixture');
  await writeManifest(manifest());
  await writeEvidence();
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it('verifies exact bytes and the signed Linux artifact', async () => {
  await expect(verifyArtifacts(verifyOptions())).resolves.toEqual(manifest());
});

it.each(['../drop.deb', 'linux/drop.deb', 'linux\\drop.deb', 'C:drop.deb', '%2e%2e.deb'])('rejects signed unsafe filename %s', async (filename) => {
  const value = manifest();
  value.artifacts[0]!.filename = filename;
  await writeManifest(value);
  await expect(verifyArtifacts(verifyOptions())).rejects.toMatchObject({ code: 'MANIFEST_INVALID' });
});

it.each([
  ['duplicate platform', (m: ReturnType<typeof manifest>) => { m.artifacts[1] = { ...m.artifacts[0]! }; }],
  ['missing Linux', (m: ReturnType<typeof manifest>) => { m.artifacts.pop(); }],
  ['candidate not approved', (m: ReturnType<typeof manifest>) => { m.artifacts[0]!.validation = 'candidate'; }],
])('rejects %s even if signed', async (_case, change) => {
  const value = manifest();
  change(value);
  await writeManifest(value);
  await expect(verifyArtifacts(verifyOptions())).rejects.toMatchObject({ code: 'MANIFEST_INVALID' });
});

it('rejects stale build commit and source version mismatch', async () => {
  await expect(verifyArtifacts({ ...verifyOptions(), expectedCommit: 'b'.repeat(40) })).rejects.toMatchObject({ code: 'COMMIT_MISMATCH' });
  await expect(verifyArtifacts({ ...verifyOptions(), expectedVersion: '0.1.17' })).rejects.toMatchObject({ code: 'VERSION_MISMATCH' });
});

it('rejects missing, malformed, or wrong Ed25519 signature', async () => {
  await expect(verifyArtifacts({ ...verifyOptions(), publicKeyPem: 'invalid key' })).rejects.toMatchObject({ code: 'PUBLIC_KEY_INVALID' });
  await writeFile(join(dir, 'release-manifest.json'), JSON.stringify(manifest(), null, 2));
  await expect(verifyArtifacts(verifyOptions())).rejects.toMatchObject({ code: 'SIGNATURE_INVALID' });
  await writeFile(join(dir, 'release-manifest.sig'), '&&&');
  await expect(verifyArtifacts(verifyOptions())).rejects.toMatchObject({ code: 'SIGNATURE_INVALID' });
  await rm(join(dir, 'release-manifest.sig'));
  await expect(verifyArtifacts(verifyOptions())).rejects.toMatchObject({ code: 'SIGNATURE_MISSING' });
});

it('rejects size, checksum, absent and symlinked binaries', async () => {
  const path = join(dir, linux.filename);
  await writeFile(path, 'different length');
  await expect(verifyArtifacts(verifyOptions())).rejects.toMatchObject({ code: 'ARTIFACT_SIZE_MISMATCH' });
  await writeFile(path, 'LOCAL DEB FIXTURE');
  await expect(verifyArtifacts(verifyOptions())).rejects.toMatchObject({ code: 'ARTIFACT_HASH_MISMATCH' });
  await rm(path);
  await expect(verifyArtifacts(verifyOptions())).rejects.toMatchObject({ code: 'ARTIFACT_MISSING' });
  await symlink(evidencePath, path, 'file');
  await expect(verifyArtifacts(verifyOptions())).rejects.toMatchObject({ code: 'ARTIFACT_MISSING' });
});

it('accepts a complete fixture only in explicit test mode', async () => {
  await expect(checkRelease(checkOptions())).resolves.toMatchObject({ status: 'GO', mode: 'test', failures: [] });
  await expect(checkRelease({ ...checkOptions(), test: false })).resolves.toMatchObject({
    status: 'NO_GO', mode: 'release', failures: ['EVIDENCE_ENVIRONMENT_INVALID'],
  });
});

it('rejects missing files, absent/failing platform gates, stale dates and wrong hashes', async () => {
  await rm(evidencePath);
  await expect(checkRelease(checkOptions())).resolves.toMatchObject({ status: 'NO_GO', failures: ['EVIDENCE_MISSING'] });
  const value = evidence();
  value.checks['native-linux'].status = 'fail';
  value.checks['provider-smoke'].date = '2025-12-11T12:00:00.000Z';
  value.artifacts.linux = 'b'.repeat(64);
  await writeEvidence(value);
  await expect(checkRelease(checkOptions())).resolves.toMatchObject({
    status: 'NO_GO', failures: expect.arrayContaining([
      'EVIDENCE_ARTIFACT_MISMATCH:linux', 'EVIDENCE_FAILED:native-linux',
      'EVIDENCE_STALE:provider-smoke',
    ]),
  });
});

it('rejects insufficient route coverage, sample failures and incorrect Linux baseline', async () => {
  const value = evidence();
  value.checks['provider-smoke'].measurements = { routes: [
    { id: 'text', kind: 'text', samples: 30, errorCount: 2, p95Ms: 10001, coldSamples: 5, warmSamples: 25 },
  ] };
  value.checks['native-linux'].measurements = native('Linux X11 x64 fixture', '0.1.14');
  await writeEvidence(value);
  await expect(checkRelease(checkOptions())).resolves.toMatchObject({
    status: 'NO_GO', failures: expect.arrayContaining([
      'EVIDENCE_MEASUREMENTS_INVALID:provider-smoke', 'EVIDENCE_MEASUREMENTS_INVALID:native-linux',
    ]),
  });
});

const coreOrigin = 'https://test.ghosttalk.example.com';

async function unsignedCandidates() {
  await rm(join(dir, 'release-manifest.json'));
  await rm(join(dir, 'release-manifest.sig'));
  for (const artifact of [linux]) {
    const { platform, arch, filename, bytes, sha256 } = artifact;
    await writeFile(join(dir, `candidate-${platform}.json`), JSON.stringify({
      schemaVersion: 1, version, commit, origin: coreOrigin, artifact: { platform, arch, filename, bytes, sha256 },
    }));
  }
}

function signOptions() {
  return { ...checkOptions(), coreOrigin, privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString() };
}

it('does not sign a candidate with test-mode evidence, mismatched provenance, or one missing native check', async () => {
  await unsignedCandidates();
  await expect(signRelease(signOptions())).resolves.toEqual({ status: 'NO_GO', failures: ['EVIDENCE_ENVIRONMENT_INVALID'] });
  await expect(signRelease({ ...signOptions(), expectedCommit: 'b'.repeat(40) })).resolves.toEqual({
    status: 'NO_GO', failures: ['CANDIDATE_INVALID'],
  });
  const nativeRecord = { ...evidence(), environment: 'staging' };
  Reflect.deleteProperty(nativeRecord.checks, 'native-linux');
  await writeEvidence(nativeRecord);
  await expect(signRelease(signOptions())).resolves.toMatchObject({
    status: 'NO_GO', failures: ['EVIDENCE_MISSING:native-linux'],
  });
});

it('signs approved candidates with matching Ed25519 keys; a signed package alone does not authorize launch', async () => {
  await unsignedCandidates();
  const nativeRecord = { ...evidence(), environment: 'staging' };
  Reflect.deleteProperty(nativeRecord.checks, 'staging');
  await writeEvidence(nativeRecord);
  const otherKey = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  await expect(signRelease({ ...signOptions(), privateKeyPem: otherKey })).resolves.toEqual({
    status: 'NO_GO', failures: ['SIGNING_KEY_INVALID'],
  });
  await expect(signRelease(signOptions())).resolves.toEqual({ status: 'SIGNED', commit, version });
  await expect(verifyArtifacts(verifyOptions())).resolves.toEqual(manifest());
  await expect(checkRelease({ ...checkOptions(), test: false })).resolves.toMatchObject({
    status: 'NO_GO', failures: ['EVIDENCE_MISSING:staging'],
  });
  await expect(signRelease(signOptions())).resolves.toEqual({ status: 'NO_GO', failures: ['SIGNING_FAILED'] });
  await expect(verifyArtifacts(verifyOptions())).resolves.toEqual(manifest());
});
