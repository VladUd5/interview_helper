import { parseArgs } from 'node:util';
import { TestClient } from './client.js';
import { createCollector } from './run.js';
import { readWavPcm } from './wav.js';

const { values: v } = parseArgs({
  options: {
    addr: { type: 'string' }, secure: { type: 'boolean', default: false }, email: { type: 'string' }, code: { type: 'string' },
    them: { type: 'string' }, me: { type: 'string' }, order: { type: 'string', default: 'text-first' }, wait: { type: 'string', default: '5' },
  },
});
if (!v.addr || !v.email || !v.code || !v.them || (v.order !== 'text-first' && v.order !== 'empty-first') || !(Number(v.wait) >= 0)) {
  console.error('usage: testclient --addr <host:port> [--secure] --email <email> --code <code> --them <wav> [--me <wav>] [--order text-first|empty-first] [--wait <seconds>]');
  process.exit(2);
}
const order = v.order;

const c = new TestClient({ addr: v.addr, secure: v.secure });
let failed = false;
try {
  await c.login(v.email, v.code);
  const id = await c.createSession('Проверка', true);
  const audio = c.openAudio(id);
  const col = createCollector({ respond: (text) => c.respondToTrigger(id, text, order), log: (l) => console.log(l), now: () => Date.now() });
  audio.onTranscript((t) => col.onTranscript(t));
  const plays = [c.play(audio, 'them', readWavPcm(v.them))];
  if (v.me) plays.push(c.play(audio, 'me', readWavPcm(v.me)));
  await Promise.all(plays);
  const r = await col.finish(Number(v.wait) * 1000);
  if (r.announcements === 0) console.error('no announcements');
  if (r.announcements === 0 || r.failed) failed = true;
  await c.complete();
} catch (e) {
  console.error((e as Error).message);
  failed = true;
} finally {
  c.close();
}
process.exit(failed ? 1 : 0);
