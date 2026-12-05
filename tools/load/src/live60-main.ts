import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Readable } from 'node:stream';
import { parseArgs } from 'node:util';
import { LIVE60_MEETINGS, LIVE60_SECONDS, decodeLive60Wav, Live60InputError, readLive60Credentials } from './live60-input.js';
import { runLive60, validateLive60Options, type Live60Options, type Live60Result } from './live60.js';

const USAGE = 'live60 --addr <host:port> --metrics <internal HTTP /metrics URL> --them <WAV> --me <WAV> [--secure --ca <PEM>] [--out <JSON>] (credentials JSON via non-TTY stdin)';
export interface Live60CliDependencies {
  stdin: Readable & { isTTY?: boolean };
  readFile(path: string): Promise<Buffer>;
  writeFile(path: string, content: string): Promise<unknown>;
  run(options: Live60Options): Promise<Live60Result>;
  stdout(line: string): void;
  stderr(line: string): void;
}
const defaults: Live60CliDependencies = {
  stdin: process.stdin, readFile, writeFile: (path, content) => writeFile(path, content, { encoding: 'utf8', mode: 0o600 }),
  run: runLive60, stdout: (line) => console.log(line), stderr: (line) => console.error(line),
};

/** Credentials are never flags/env and no untrusted exception reaches the console. */
export async function live60Main(argv: string[], deps: Live60CliDependencies = defaults): Promise<number> {
  let options: Live60Options;
  let out: string | undefined;
  try {
    const { values } = parseArgs({ args: argv, strict: true, allowPositionals: false, options: {
      addr: { type: 'string' }, metrics: { type: 'string' }, them: { type: 'string' }, me: { type: 'string' },
      secure: { type: 'boolean', default: false }, ca: { type: 'string' }, out: { type: 'string' },
    } });
    if (!values.addr || !values.metrics || !values.them || !values.me || (values.ca && !values.secure) || values.out === '') throw new Live60InputError();
    out = values.out;
    const them = decodeLive60Wav(await deps.readFile(values.them));
    const me = decodeLive60Wav(await deps.readFile(values.me));
    // Check a custom root can be read before constructing the first RPC client.
    if (values.ca && !(await deps.readFile(values.ca)).length) throw new Live60InputError();
    const credentials = await readLive60Credentials(deps.stdin, LIVE60_MEETINGS);
    options = { addr: values.addr, metrics: values.metrics, them, me, credentials, seconds: LIVE60_SECONDS, secure: values.secure, caFile: values.ca };
    validateLive60Options(options);
  } catch {
    deps.stderr(`Некорректный ввод. ${USAGE}`);
    return 2;
  }
  try {
    const result = await deps.run(options);
    const json = JSON.stringify(result, null, 2);
    deps.stdout(json);
    if (out) await deps.writeFile(out, `${json}\n`);
    return result.passed ? 0 : 1;
  } catch {
    deps.stderr('Прогон не завершён или отчёт не записан');
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await live60Main(process.argv.slice(2));
}
