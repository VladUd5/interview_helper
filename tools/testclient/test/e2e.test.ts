import { afterAll, describe, expect, it } from 'vitest';
import { bundleAvailable } from '@ia/bundle-tools/loader';
import { TestClient } from '../src/client.js';
import { startSystem } from './system.js';

describe.skipIf(!bundleAvailable())('сквозная проверка: клиент, узел, ядро, база', () => {
  const stops: (() => Promise<void>)[] = [];
  afterAll(async () => { for (const s of stops.reverse()) await s(); });

  it('сквозной путь через узел, ядро и базу', async () => {
    const sys = await startSystem({ script: [{ lane: 'them', atSec: 1, text: 'Расскажите, как работает сборщик мусора в Go?' }] });
    stops.push(sys.stop);
    const c = new TestClient({ addr: sys.addr });
    stops.push(async () => c.close());
    await c.login('user@mail.ru', '000000');
    const id = await c.createSession('Проверка', true); const audio = c.openAudio(id);
    const triggers: any[] = []; audio.onTranscript((t) => t.autoAiTriggered && triggers.push(t));
    // the fake speech finishes the 7-word utterance at 3.1 s and confirms it after the trailing pause, so 3 s of audio is not enough
    await Promise.all([c.play(audio, 'them', Buffer.alloc(32000 * 5)), c.play(audio, 'me', Buffer.alloc(32000 * 5))]);
    for (let i = 0; i < 20 && triggers.length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    expect(triggers).toHaveLength(1);
    const a = await c.respondToTrigger(id, triggers[0].text);
    expect(a).toMatchObject({ text: 'Ответ smart-model', error: null });
    await c.complete(); await sys.flush();
    const feed = await sys.feed(id);
    expect(feed.filter((e) => e.type !== 'service').map((e) => e.type)).toEqual(['utterance', 'request', 'answer']);
    expect(feed.find((e) => e.type === 'answer')).toMatchObject({ outcome: 'done', model: 'fake-smart' });
    expect(feed.filter((e) => e.type === 'service').map((e: any) => e.kind)).toEqual(expect.arrayContaining(['meeting_open', 'meeting_close']));
    expect((await sys.meetingRow(id)).close_reason).toBe('user');
  }, 30_000);
});
