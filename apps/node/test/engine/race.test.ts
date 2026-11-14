import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TextChoice, TextModel } from '@ia/shared';
import { FakeText } from '../../src/providers/text-fake.js';
import { generate, type GenerationResult } from '../../src/engine/generation.js';

const model = (key: string, name: string): TextModel => ({ key, provider: 'fake', model: name, reasoning: 'off', firstTokenDeadlineMs: 3000 });
const choice: TextChoice = {
  primary: model('fake-smart', 'smart-model'),
  fallbacks: [model('fake-fast', 'fast-model'), model('fake-backup', 'backup-model')],
};

describe('generate with a race on the first-token deadline', () => {
  let fake: FakeText;
  beforeEach(() => { vi.useFakeTimers(); fake = new FakeText(); });
  afterEach(() => { vi.useRealTimers(); });

  const log: string[] = [];
  function run(signal: AbortSignal = new AbortController().signal): Promise<{ result: GenerationResult; text: string }> {
    let text = ''; log.length = 0;
    return generate({
      choice, body: { system: 's', messages: [{ role: 'user', parts: [{ type: 'text', text: 'q' }] }] },
      providers: () => fake, signal, raceOnDeadline: true,
      hooks: {
        onRequest: (m, i) => { log.push(`request:${m.key}:${i}`); },
        onFirst: (m, i) => { log.push(`first:${m.key}:${i}`); },
        onFailure: (m, i) => { log.push(`failure:${m.key}:${i}`); },
        onDelta: (t) => { text += t; },
      },
    }).then((result) => ({ result, text }));
  }

  it('основная молчит — запасная стартует через 3 с и побеждает', async () => {
    fake.behaviors['smart-model'] = { hang: true }; const p = run(); await vi.advanceTimersByTimeAsync(2999);
    expect(fake.calls).toHaveLength(1); await vi.advanceTimersByTimeAsync(1); expect(fake.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await p).result).toMatchObject({ outcome: 'done', model: 'fake-fast', fallbackIndex: 1 }); expect(fake.calls[0]?.aborted).toBe(true);
  });
  it('основная успела раньше запасной — побеждает основная', async () => {
    fake.behaviors['smart-model'] = { firstTokenMs: 3100 }; fake.behaviors['fast-model'] = { firstTokenMs: 300 };
    const p = run(); await vi.advanceTimersByTimeAsync(5000);
    expect((await p).result).toMatchObject({ model: 'fake-smart', fallbackIndex: 0 }); expect(fake.calls[1]?.aborted).toBe(true);
  });
  it('запасная обогнала медленную основную', async () => {
    fake.behaviors['smart-model'] = { firstTokenMs: 3500 }; const p = run(); await vi.advanceTimersByTimeAsync(5000);
    const r = await p;
    expect(r.result).toMatchObject({ model: 'fake-fast', fallbackIndex: 1 }); expect(r.text).toBe('Ответ fast-model');
  });
  it('обе молчат — вторая запасная стартует через 6 с', async () => {
    fake.behaviors['smart-model'] = { hang: true }; fake.behaviors['fast-model'] = { hang: true }; const p = run();
    await vi.advanceTimersByTimeAsync(5999); expect(fake.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1001); expect((await p).result).toMatchObject({ model: 'fake-backup', fallbackIndex: 2 });
  });
  it('основная упала до лимита — запасная стартует сразу', async () => {
    fake.behaviors['smart-model'] = { failBeforeFirst: true }; const p = run(); await vi.advanceTimersByTimeAsync(400);
    expect(fake.calls).toHaveLength(2); await vi.advanceTimersByTimeAsync(1000); expect((await p).result.fallbackIndex).toBe(1);
  });
  it('в тексте нет смеси двух моделей', async () => {
    fake.behaviors['smart-model'] = { firstTokenMs: 3290, text: 'AAA AAA' }; fake.behaviors['fast-model'] = { firstTokenMs: 300, text: 'BBB BBB' };
    const p = run(); await vi.advanceTimersByTimeAsync(6000); expect(['AAA AAA', 'BBB BBB']).toContain((await p).text);
  });
  it('все три упали — failed', async () => {
    fake.behaviors['*'] = { failBeforeFirst: true }; const p = run(); await vi.advanceTimersByTimeAsync(2000);
    expect((await p).result).toMatchObject({ outcome: 'failed' }); expect(fake.calls).toHaveLength(3);
  });
  it('внешний обрыв гасит все запущенные модели', async () => {
    fake.behaviors['*'] = { hang: true }; const ac = new AbortController(); const p = run(ac.signal);
    await vi.advanceTimersByTimeAsync(3000); ac.abort();
    expect((await p).result.outcome).toBe('aborted'); expect(fake.calls.every((c) => c.aborted)).toBe(true);
  });

  it('запасная упала, пока основная просрочила срок — вторая запасная стартует сразу', async () => {
    fake.behaviors['smart-model'] = { firstTokenMs: 4000 }; fake.behaviors['fast-model'] = { failBeforeFirst: true };
    let settled = false; const p = run(); void p.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(3500);
    expect(fake.calls).toHaveLength(3); expect(log).toContain('failure:fake-fast:1'); expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect((await p).result).toMatchObject({ outcome: 'done', model: 'fake-backup', fallbackIndex: 2 });
    expect(log.filter((l) => l.startsWith('failure'))).toEqual(['failure:fake-fast:1']);
    expect(log.filter((l) => l.startsWith('first'))).toEqual(['first:fake-backup:2']);
  });
  it('основная висит, запасная упала сразу — вторая запасная не ждёт основную', async () => {
    fake.behaviors['smart-model'] = { hang: true }; fake.behaviors['fast-model'] = { failBeforeFirst: true, firstTokenMs: 0 };
    const p = run(); await vi.advanceTimersByTimeAsync(3100);
    expect(fake.calls).toHaveLength(3); await vi.advanceTimersByTimeAsync(1000);
    expect((await p).result).toMatchObject({ outcome: 'done', model: 'fake-backup', fallbackIndex: 2 });
  });
  it('запущенная в пределах срока ещё жива — упавшая не запускает следующую', async () => {
    fake.behaviors['smart-model'] = { firstTokenMs: 3500, failBeforeFirst: true }; fake.behaviors['fast-model'] = { firstTokenMs: 2000 };
    const p = run(); await vi.advanceTimersByTimeAsync(3600);
    expect(log).toContain('failure:fake-smart:0'); expect(fake.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(5000);
    expect((await p).result).toMatchObject({ model: 'fake-fast', fallbackIndex: 1 }); expect(fake.calls).toHaveLength(2);
  });
  it('все три молчат — после последнего срока один период ожидания и failed', async () => {
    fake.behaviors['*'] = { hang: true }; let settled = false; const p = run(); void p.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(11999); expect(settled).toBe(false); expect(fake.calls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect((await p).result).toMatchObject({ outcome: 'failed' });
    expect(fake.calls.every((c) => c.aborted)).toBe(true); expect(vi.getTimerCount()).toBe(0);
  });
  it('основная упала, когда запасная уже стартовала — побеждает запасная', async () => {
    fake.behaviors['smart-model'] = { firstTokenMs: 3500, failBeforeFirst: true }; fake.behaviors['fast-model'] = { firstTokenMs: 1000 };
    const p = run(); await vi.advanceTimersByTimeAsync(3600);
    expect(log).toContain('failure:fake-smart:0');
    await vi.advanceTimersByTimeAsync(5000);
    expect((await p).result).toMatchObject({ outcome: 'done', model: 'fake-fast', fallbackIndex: 1 });
    expect(log).toEqual(['request:fake-smart:0', 'request:fake-fast:1', 'failure:fake-smart:0', 'first:fake-fast:1']);
  });
  it('проигравшая, оборванная победителем, не вызывает onFailure', async () => {
    fake.behaviors['smart-model'] = { firstTokenMs: 3100 }; fake.behaviors['fast-model'] = { firstTokenMs: 300 };
    const p = run(); await vi.advanceTimersByTimeAsync(5000); await p;
    expect(fake.calls[1]?.aborted).toBe(true);
    expect(log).toEqual(['request:fake-smart:0', 'request:fake-fast:1', 'first:fake-smart:0']);
  });
  it('внешний обрыв не вызывает onFailure', async () => {
    fake.behaviors['*'] = { hang: true }; const ac = new AbortController(); const p = run(ac.signal);
    await vi.advanceTimersByTimeAsync(3000); ac.abort(); await p;
    expect(log.some((l) => l.startsWith('failure'))).toBe(false);
  });
  it('обрыв после победы основной при уже запущенной запасной отдаёт победителя', async () => {
    fake.behaviors['smart-model'] = { firstTokenMs: 3100, text: 'a b c d', tokenMs: 1000 }; fake.behaviors['fast-model'] = { hang: true };
    const ac = new AbortController(); const p = run(ac.signal);
    await vi.advanceTimersByTimeAsync(3500); expect(fake.calls).toHaveLength(2); ac.abort();
    expect((await p).result).toMatchObject({ outcome: 'aborted', model: 'fake-smart', fallbackIndex: 0 });
  });
  it('слушатель внешнего сигнала не остаётся после завершения', async () => {
    const ac = new AbortController(); let open = 0;
    const add = ac.signal.addEventListener.bind(ac.signal); const remove = ac.signal.removeEventListener.bind(ac.signal);
    ac.signal.addEventListener = ((...a: Parameters<typeof add>) => { open++; add(...a); }) as typeof add;
    ac.signal.removeEventListener = ((...a: Parameters<typeof remove>) => { open--; remove(...a); }) as typeof remove;
    fake.behaviors['smart-model'] = { hang: true }; const p = run(ac.signal);
    await vi.advanceTimersByTimeAsync(10000); await p;
    expect(open).toBe(0);
  });

  describe('таймеры не остаются', () => {
    it('после победителя', async () => {
      fake.behaviors['smart-model'] = { hang: true }; const p = run(); await vi.advanceTimersByTimeAsync(5000); await p;
      expect(vi.getTimerCount()).toBe(0);
    });
    it('после падения всех трёх', async () => {
      fake.behaviors['*'] = { failBeforeFirst: true }; const p = run(); await vi.advanceTimersByTimeAsync(2000); await p;
      expect(vi.getTimerCount()).toBe(0);
    });
    it('после внешнего обрыва', async () => {
      fake.behaviors['*'] = { hang: true }; const ac = new AbortController(); const p = run(ac.signal);
      await vi.advanceTimersByTimeAsync(3000); ac.abort(); await p; await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
