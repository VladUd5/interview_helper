import { parseArgs } from 'node:util';
import { evidenceFailures, readEvidence } from './evidence.mjs';
import { isMain, ReleaseError, sourceRelease } from './manifest.mjs';
import { verifyArtifacts } from './verify-artifact.mjs';

function noGo(mode, error) {
  return { status: 'NO_GO', mode, failures: [error instanceof ReleaseError ? error.code : 'CHECK_FAILED'] };
}

export async function checkRelease(options) {
  const mode = options.test ? 'test' : 'release';
  try {
    const manifest = await verifyArtifacts(options);
    const evidence = await readEvidence(options.evidencePath);
    const failures = evidenceFailures(evidence, manifest, { now: options.now ?? new Date(), test: options.test });
    return {
      status: failures.length === 0 ? 'GO' : 'NO_GO', mode,
      commit: manifest.commit, version: manifest.version, failures,
    };
  } catch (error) {
    return noGo(mode, error);
  }
}

if (isMain(import.meta.url)) {
  let test = false;
  let report;
  try {
    const { values } = parseArgs({
      options: {
        directory: { type: 'string' },
        evidence: { type: 'string' },
        test: { type: 'boolean' },
      },
    });
    test = values.test === true;
    report = await checkRelease({
      directory: values.directory ?? process.env.DOWNLOADS_DIR,
      publicKeyPem: process.env.RELEASE_PUBLIC_KEY_PEM,
      evidencePath: values.evidence,
      test,
      ...await sourceRelease(),
    });
  } catch (error) {
    report = noGo(test ? 'test' : 'release', error);
  }
  console.log(JSON.stringify(report));
  if (report.status !== 'GO') process.exitCode = 1;
}
