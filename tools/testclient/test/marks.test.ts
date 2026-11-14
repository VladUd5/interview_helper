import { afterAll, describe, expect, it } from 'vitest';
import { bundleAvailable } from '@ia/bundle-tools/loader';
import type { MeetingEvent } from '@ia/shared';
import { TestClient } from '../src/client.js';
import { startSystem } from './system.js';

describe.skipIf(!bundleAvailable())('отметки времени автоответа, подставные провайдеры', () => {
  const stops: (() => Promise<void>)[] = [];
  afterAll(async () => { for (const s of stops.reverse()) await s(); });

  async function runScenario(): Promise<MeetingEvent[]> {
    const sys = await startSystem({ script: [{ lane: 'them', atSec: 1, text: 'Расскажите, как работает сборщик мусора в Go?' }] });
    stops.push(sys.stop);
    const c = new TestClient({ addr: sys.addr });
    stops.push(async () => c.close());
    await c.login('user@mail.ru', '000000');
    const id = await c.createSession('Проверка', true); const audio = c.openAudio(id);
    const triggers: any[] = []; audio.onTranscript((t) => t.autoAiTriggered && triggers.push(t));
    await Promise.all([c.play(audio, 'them', Buffer.alloc(32000 * 5)), c.play(audio, 'me', Buffer.alloc(32000 * 5))]);
    for (let i = 0; i < 20 && triggers.length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    expect(triggers).toHaveLength(1);
    await c.respondToTrigger(id, triggers[0].text);
    await c.complete(); await sys.flush();
    return sys.feed(id);
  }

  it('у автоответа в ядре есть все отметки и они идут по порядку', async () => {
    const feed = await runScenario();
    const m = (feed.find((e) => e.type === 'answer') as Extract<MeetingEvent, { type: 'answer' }>).marks;
    for (const k of ['speechEnd', 'pause', 'decision', 'request', 'modelFirst', 'confirm', 'clientFirst', 'end'] as const) expect(m[k], k).toBeTypeOf('number');
    expect(m.speechEnd! <= m.pause! && m.pause! <= m.decision! && m.request! <= m.modelFirst! && m.clientFirst! <= m.end!).toBe(true);
  }, 30_000);

  it('healthz узла сообщает о ядре', async () => {
    const sys = await startSystem();
    stops.push(sys.stop);
    expect(await (await fetch(sys.httpUrl + '/healthz')).json()).toMatchObject({ ok: true, meetings: 0, core: 'ok' });
  }, 30_000);
});
