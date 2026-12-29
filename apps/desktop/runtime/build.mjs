import { validateCoreOrigin } from '../../../tools/release/core-origin.mjs';
import { build } from 'esbuild';
import { mkdir, copyFile, chmod, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_CORE_ORIGIN = 'https://ghosttalk.tech';
const args = process.argv.slice(2);
const dev = args.length === 1 && args[0] === '--dev';
const beta = args.length === 1 && args[0] === '--beta';
const commercial = args.length === 1 && args[0] === '--commercial';
if (args.length !== 0 && !dev && !beta && !commercial) {
  throw new Error('Usage: node runtime/build.mjs [--dev | --beta | --commercial]');
}
const releaseOrigin = commercial
  ? validateCoreOrigin(process.env.RELEASE_CORE_ORIGIN)
  : (!dev && !beta)
    ? validateCoreOrigin(process.env.RELEASE_CORE_ORIGIN ?? DEFAULT_CORE_ORIGIN)
    : undefined;

const runtime = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(runtime, '../../..');
const bundle = path.join(runtime, 'bundle');
await mkdir(path.join(bundle, 'proto/assistant/v1'), { recursive: true });
const packagedHost = releaseOrigin ? new URL(releaseOrigin).hostname : beta ? 'ghosttalk.tech' : undefined;
const mode = dev ? 'development' : beta ? 'beta' : 'commercial';
const coreOrigin = path.join(bundle, 'core-origin');
await writeFile(coreOrigin, `${mode}\n${packagedHost ? `https://${packagedHost}` : 'http://127.0.0.1:8090'}\n`);
// Installed resources are owned by the package manager; regular users must read the origin.
await chmod(coreOrigin, 0o644);
await build({
  entryPoints: [path.join(runtime, 'worker.ts')], outfile: path.join(bundle, 'worker.cjs'),
  bundle: true, platform: 'node', target: 'node24', format: 'cjs',
  // Existing native.ts locates proto files relative to import.meta.url. CJS needs a runtime URL.
  define: {
    'import.meta.url': '__runtimeImportMetaUrl',
    __REPLIKA_BETA_HOST__: packagedHost ? JSON.stringify(packagedHost) : 'undefined',
  },
  banner: { js: 'const __runtimeImportMetaUrl = require("node:url").pathToFileURL(__filename).href;' },
  logLevel: 'warning',
});
await copyFile(path.join(root, 'proto/assistant/v1/meeting.proto'), path.join(bundle, 'proto/assistant/v1/meeting.proto'));
const executable = path.join(bundle, process.platform === 'win32' ? 'node.exe' : 'node');
await copyFile(await realpath(process.execPath), executable);
if (process.platform !== 'win32') await chmod(executable, 0o755);
