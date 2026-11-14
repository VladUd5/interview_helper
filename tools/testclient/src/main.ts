import { parseArgs } from 'node:util';
import { TestClient } from './client.js';
import { readWavPcm } from './wav.js';

const { values: v } = parseArgs({
  options: {
    addr: { type: 'string' }, secure: { type: 'boolean', default: false }, email: { type: 'string' }, code: { type: 'string' },
    them: { type: 'string' }, me: { type: 'string' }, order: { type: 'string', default: 'text-first' },
  },
});
if (!v.addr || !v.email || !v.code || !v.them || (v.order !== 'text-first' && v.order !== 'empty-first')) {
  console.error('usage: testclient --addr <host:port> [--secure] --email <email> --code <code> --them <wav> [--me <wav>] [--order text-first|empty-first]');
  process.exit(2);
}
const order = v.order;

const c = new TestClient({ addr: v.addr, secure: v.secure });
let failed = false;
try {
  await c.login(v.email, v.code);
  const id = await c.createSession('Проверка', true);
  const audio = c.openAudio(id);
  const answers: Promise<void>[] = [];
  const started = Date.now();
  audio.onTranscript((t) => {
    if (!t.autoAiTriggered) return;
    const at = Date.now();
    answers.push(c.respondToTrigger(id, t.text, order).then((a) => {
      console.log(`announcement at ${((at - started) / 1000).toFixed(1)} s, first chunk after ${a.firstChunkAt ? a.firstChunkAt - at : -1} ms, answer length ${a.text.length}${a.error ? `, error ${a.error}` : ''}`);
      if (!a.text || a.error) failed = true;
    }));
  });
  const plays = [c.play(audio, 'them', readWavPcm(v.them))];
  if (v.me) plays.push(c.play(audio, 'me', readWavPcm(v.me)));
  await Promise.all(plays);
  await new Promise((r) => setTimeout(r, 500));
  await Promise.all(answers);
  if (answers.length === 0) { console.error('no announcements'); failed = true; }
  await c.complete();
} catch (e) {
  console.error((e as Error).message);
  failed = true;
} finally {
  c.close();
}
process.exit(failed ? 1 : 0);
