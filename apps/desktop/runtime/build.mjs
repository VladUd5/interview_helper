import { build } from 'esbuild';
import { mkdir, copyFile, chmod, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const beta = args.length === 1 && args[0] === '--beta';
if (args.length !== 0 && !beta) throw new Error('Usage: node runtime/build.mjs [--beta]');

const runtime = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(runtime, '../../..');
const bundle = path.join(runtime, 'bundle');
await mkdir(path.join(bundle, 'proto/assistant/v1'), { recursive: true });
await build({
  entryPoints: [path.join(runtime, 'worker.ts')], outfile: path.join(bundle, 'worker.cjs'),
  bundle: true, platform: 'node', target: 'node24', format: 'cjs',
  // Existing native.ts locates proto files relative to import.meta.url. CJS needs a runtime URL.
  define: {
    'import.meta.url': '__runtimeImportMetaUrl',
    __REPLIKA_BETA_HOST__: beta ? JSON.stringify('201.50.112.5') : 'undefined',
  },
  banner: { js: 'const __runtimeImportMetaUrl = require("node:url").pathToFileURL(__filename).href;' },
  logLevel: 'warning',
});
await copyFile(path.join(root, 'proto/assistant/v1/meeting.proto'), path.join(bundle, 'proto/assistant/v1/meeting.proto'));
const executable = path.join(bundle, process.platform === 'win32' ? 'node.exe' : 'node');
await copyFile(await realpath(process.execPath), executable);
if (process.platform !== 'win32') await chmod(executable, 0o755);
