import { parseArgs } from 'node:util';
import { TestClient } from './client.js';
import { createCollector } from './run.js';
import { readWavPcm } from './wav.js';
import { readLoginCode } from './login-code.js';

const options = {
  options: {
    addr: { type: 'string' }, secure: { type: 'boolean', default: false }, email: { type: 'string' }, code: { type: 'string' },
    'request-code': { type: 'boolean' }, 'code-stdin': { type: 'boolean' },
    ca: { type: 'string' }, 'expect-no-reconnect': { type: 'boolean', default: false },
    them: { type: 'string' }, me: { type: 'string' }, order: { type: 'string', default: 'text-first' }, wait: { type: 'string', default: '5' },
  },
} as const;
function usage(): never {
  console.error('usage: testclient --addr <host:port> [--secure [--ca <file>]] --email <email> (--request-code | (--code-stdin | --code <code>) --them <wav> [--me <wav>] [--order text-first|empty-first] [--wait <seconds>] [--expect-no-reconnect])');
  process.exit(2);
}
const parsed = (() => { try { return parseArgs(options); } catch { return usage(); } })();
const v = parsed.values;
const modes = Number(Boolean(v['request-code'])) + Number(Boolean(v['code-stdin'])) + Number(v.code !== undefined);
if ((v.ca && !v.secure) || !v.addr || !v.email || modes !== 1 ||
  (!v['request-code'] && (!v.them || v.code === '' || (v.order !== 'text-first' && v.order !== 'empty-first') || !Number.isFinite(Number(v.wait)) || Number(v.wait) < 0)) ||
  (v['code-stdin'] && process.stdin.isTTY)) {
  usage();
}
const order = v.order as 'text-first' | 'empty-first';

let c: TestClient | undefined;
let failed = false;
let authenticated = false;
try {
  c = new TestClient({ addr: v.addr, secure: v.secure, caFile: v.ca });
  if (v['request-code']) {
    await c.requestLoginCode(v.email);
    console.log('Login code requested.');
  } else {
    if (v['code-stdin']) await c.confirmLogin(v.email, await readLoginCode(process.stdin));
    else await c.login(v.email, v.code!);
    authenticated = true;
    const client = c;
    const id = await c.createSession('Проверка', true);
    const audio = c.openAudio(id);
    const col = createCollector({ respond: (text) => client.respondToTrigger(id, text, order), log: (l) => console.log(l), now: () => Date.now() });
    audio.onTranscript((t) => col.onTranscript(t));
    const plays = [c.play(audio, 'them', readWavPcm(v.them!))];
    if (v.me) plays.push(c.play(audio, 'me', readWavPcm(v.me)));
    await Promise.all(plays);
    await audio.flush();
    const r = await col.finish(Number(v.wait) * 1000);
    if (r.announcements === 0) console.error('no announcements');
    if (r.announcements === 0 || r.failed) failed = true;
    // Finish intentionally before completeSession closes the server-side meeting.
    await audio.finish();
    if (v['expect-no-reconnect'] && audio.disconnected) {
      console.error('audio stream disconnected');
      failed = true;
    }
    await c.complete();
  }
} catch (e) {
  console.error(authenticated ? (e as Error).message : 'Login failed.');
  failed = true;
} finally {
  c?.close();
}
process.exit(failed ? 1 : 0);
