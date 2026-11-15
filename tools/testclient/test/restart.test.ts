import { afterAll, describe, expect, it, vi } from 'vitest';
import { bundleAvailable } from '@ia/bundle-tools/loader';
import { TestClient } from '../src/client.js';
import { startSystem } from './system.js';

describe.skipIf(!bundleAvailable())('перезапуск узла посреди встречи', () => {
  const stops: (() => Promise<void>)[] = [];
  afterAll(async () => { for (const s of stops.reverse()) await s(); });

  it('клиент переоткрывает аудиопотоки после перезапуска узла и получает автоответ', async () => {
    const sys = await startSystem({ script: [{ lane: 'them', atSec: 1, text: 'Первый вопрос?' }] });
    stops.push(sys.stop);
    const c = new TestClient({ addr: sys.addr });
    stops.push(async () => c.close());
    await c.login('user@mail.ru', '000000');
    const id = await c.createSession('t', true);
    let audio = c.openAudio(id);
    await c.play(audio, 'them', Buffer.alloc(32000 * 3)); await sys.flush();
    await sys.restartNode({ script: [{ lane: 'them', atSec: 1, text: 'Второй вопрос?' }] });
    audio = c.openAudio(id);
    const triggers: any[] = []; audio.onTranscript((t) => t.autoAiTriggered && triggers.push(t));
    await c.play(audio, 'them', Buffer.alloc(32000 * 3));
    await vi.waitFor(() => expect(triggers).toHaveLength(1), { timeout: 10_000 });
    expect(triggers.map((t) => t.text)).toEqual(['Второй вопрос?']);
    expect((await c.respondToTrigger(id, triggers[0].text)).error).toBeNull();
  }, 40_000);
});
