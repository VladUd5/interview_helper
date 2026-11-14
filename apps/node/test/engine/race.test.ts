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

  function run(signal: AbortSignal = new AbortController().signal): Promise<{ result: GenerationResult; text: string }> {
    let text = '';
    return generate({
      choice, body: { system: 's', messages: [{ role: 'user', parts: [{ type: 'text', text: 'q' }] }] },
      providers: () => fake, signal, raceOnDeadline: true,
      hooks: { onRequest: () => {}, onFirst: () => {}, onDelta: (t) => { text += t; } },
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
});
