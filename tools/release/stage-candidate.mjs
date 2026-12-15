import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { validateCoreOrigin } from './core-origin.mjs';
import { artifactDigest, artifactFilename, ReleaseError, sourceRelease } from './manifest.mjs';

const TARGETS = {
  linux: { host: 'linux', triple: 'x86_64-unknown-linux-gnu', bundle: 'deb', extension: '.deb' },
};

function verifyDebianPackage(path, version) {
  const command = (args) => execFileSync('dpkg-deb', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const field = (name) => command(['-f', path, name]).trim();
  if (field('Package') !== 'replika' || field('Version') !== version || field('Architecture') !== 'amd64') {
    throw new ReleaseError('DEBIAN_METADATA_INVALID');
  }
  const listing = command(['-c', path]).split('\n');
  const required = ['usr/bin/replika', 'platform/replika-protection', 'platform/replika-snapshot',
    'platform/libdisplay-affinity.so.1', 'runtime/node', 'runtime/core-origin',
    'runtime/worker.cjs', 'runtime/proto/assistant/v1/meeting.proto'];
  if (!required.every((file) => listing.some((entry) => entry.endsWith('/' + file) || entry.endsWith(' ' + file)))) {
    throw new ReleaseError('DEBIAN_RESOURCES_MISSING');
  }
}

try {
  const { values } = parseArgs({ options: { platform: { type: 'string' }, output: { type: 'string' } } });
  const { platform, output } = values;
  if (!Object.hasOwn(TARGETS, platform) || !output) throw new ReleaseError('CANDIDATE_ARGUMENTS_INVALID');
  const target = TARGETS[platform];
  if (process.platform !== target.host || process.arch !== 'x64') throw new ReleaseError('CANDIDATE_HOST_MISMATCH');
  const origin = validateCoreOrigin(process.env.RELEASE_CORE_ORIGIN);
  const { expectedVersion: version, expectedCommit: commit } = await sourceRelease();
  if (process.env.GITHUB_SHA && process.env.GITHUB_SHA !== commit) throw new ReleaseError('COMMIT_MISMATCH');

  const desktop = fileURLToPath(new URL('../../apps/desktop/', import.meta.url));
  const runtime = join(desktop, 'runtime', 'bundle');
  if (await readFile(join(runtime, 'core-origin'), 'utf8') !== `commercial\n${origin}\n`) {
    throw new ReleaseError('CANDIDATE_ORIGIN_MISMATCH');
  }
  const release = join(process.env.CARGO_TARGET_DIR ?? join(desktop, 'target'), target.triple, 'release');
  const bundle = join(release, 'bundle', target.bundle);
  const candidates = (await readdir(bundle)).filter((entry) => entry.endsWith(target.extension));
  if (candidates.length !== 1) throw new ReleaseError('CANDIDATE_COUNT_INVALID');
  const source = join(bundle, candidates[0]);
  verifyDebianPackage(source, version);

  await mkdir(output, { recursive: true });
  const filename = artifactFilename(version, platform);
  const destination = join(output, filename);
  await copyFile(source, destination, constants.COPYFILE_EXCL);
  const artifact = { platform, arch: 'x64', filename, ...await artifactDigest(destination) };
  await writeFile(join(output, `candidate-${platform}.json`),
    JSON.stringify({ schemaVersion: 1, version, commit, origin, artifact }, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ status: 'CANDIDATE', platform, version, commit }));
} catch (error) {
  console.log(JSON.stringify({ status: 'INVALID', reason: error instanceof ReleaseError ? error.code : 'CANDIDATE_FAILED' }));
  process.exitCode = 1;
}
