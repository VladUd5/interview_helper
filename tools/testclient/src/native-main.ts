import { runNativeCli } from './native-cli.js';

const controller = new AbortController();
const cancel = (): void => controller.abort();
process.once('SIGINT', cancel);
process.once('SIGTERM', cancel);
try {
  process.exitCode = await runNativeCli(process.argv.slice(2), {
    input: process.stdin, out: (text) => { process.stdout.write(text); },
    error: (text) => { process.stderr.write(text); }, signal: controller.signal,
  });
} finally {
  process.removeListener('SIGINT', cancel);
  process.removeListener('SIGTERM', cancel);
}
