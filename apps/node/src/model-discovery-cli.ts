import { parseArgs } from 'node:util';
import { relative } from 'node:path';
import { repoRoot } from './config.js';
import { discoverModels, writeCandidateCatalogArtifact } from './providers/model-discovery.js';

try {
  const { values } = parseArgs({
    options: {
      offline: { type: 'boolean' },
      out: { type: 'string' },
      'no-artifact': { type: 'boolean' },
    },
    strict: true,
    allowPositionals: false,
  });
  const offline = Boolean(values.offline);
  const discovery = await discoverModels(process.env, offline);
  if (values['no-artifact']) {
    console.log(JSON.stringify(discovery, null, 2));
  } else {
    const written = await writeCandidateCatalogArtifact(discovery, {
      ...(values.out ? { outPath: values.out } : {}),
    });
    console.log(JSON.stringify({
      ...discovery,
      candidateCatalog: {
        path: relative(repoRoot(), written.path) || written.path,
        autoEnabled: false,
        unverifiedCount: written.artifact.unverifiedRoutes.length,
        missingCount: written.artifact.missingIdentities.length,
      },
    }, null, 2));
  }
} catch (error) {
  if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
    console.error('Usage: npm run models:discover -- [--offline] [--out <path>] [--no-artifact]');
  } else {
    console.error('Model candidate inventory could not be read.');
  }
  process.exitCode = 1;
}
