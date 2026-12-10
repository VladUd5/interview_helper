import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TextChoice, TextModel } from '@ia/shared';
import { FakeText } from '../../src/providers/text-fake.js';
import { generate, type GenerationResult } from '../../src/engine/generation.js';

const model = (key: string, name: string): TextModel => ({ key, provider: 'fake', model: name, reasoning: 'off', firstTokenDeadlineMs: 1000 });
const choice: TextChoice = {
  primary: model('fake-smart', 'smart-model'),
  fallbacks: [model('fake-fast', 'fast-model'), model('fake-backup', 'backup-model')],
};

describe('generate', () => {
  let fake: FakeText;
  let ac: AbortController;
  beforeEach(() => { vi.useFakeTimers(); fake = new FakeText(); ac = new AbortController(); });
  afterEach(() => { vi.useRealTimers(); });

  async function run(c: TextChoice = choice): Promise<{ result: GenerationResult; text: string; requests: [string, number][]; firsts: number; failures: [string, number, string][] }> {
    let text = '';
    const failures: [string, number, string][] = [];
    let firsts = 0;
    const requests: [string, number][] = [];
    const p = generate({
      choice: c, body: { system: 's', messages: [{ role: 'user', parts: [{ type: 'text', text: 'q' }] }] },
      providers: () => fake, signal: ac.signal, raceOnDeadline: false,
      hooks: { onRequest: (m, i) => requests.push([m.key, i]), onFirst: () => { firsts++; }, onDelta: (t) => { text += t; },
        onFailure: (m, i, err) => failures.push([m.key, i, (err as Error).constructor.name]) },
    });
    await vi.runAllTimersAsync();
    const result = await p;
    return { result, text, requests, firsts, failures };
  }

  it('основная отвечает', async () => {
    const r = await run();
    expect(r.result).toMatchObject({ outcome: 'done', model: 'fake-smart', fallbackIndex: 0, usage: expect.any(Object) });
    expect(r.text).toBe('Ответ smart-model'); expect(r.requests).toEqual([['fake-smart', 0]]);
    expect(r.firsts).toBe(1);
  });
  it('сбой до первых слов — первая запасная', async () => {
    fake.behaviors['smart-model'] = { failBeforeFirst: true };
    const r = await run();
    expect(r.result).toMatchObject({ outcome: 'done', model: 'fake-fast', fallbackIndex: 1 });
    expect(r.text).toBe('Ответ fast-model');
  });
  it('пустой ответ — тоже сбой', async () => {
    fake.behaviors['smart-model'] = { empty: true }; fake.behaviors['fast-model'] = { empty: true };
    expect((await run()).result).toMatchObject({ outcome: 'done', model: 'fake-backup', fallbackIndex: 2 });
  });
  it('все три не ответили — failed, наружу ничего не ушло', async () => {
    fake.behaviors['*'] = { failBeforeFirst: true };
    const r = await run();
    expect(r.result).toMatchObject({ outcome: 'failed', model: 'fake-smart', usage: null });
    expect(r.text).toBe(''); expect(r.firsts).toBe(0); expect(fake.calls).toHaveLength(3);
  });
  it('обрыв после первых слов — cut, без переключения', async () => {
    fake.behaviors['smart-model'] = { text: 'раз два три', failAfterChars: 4 };
    const r = await run();
    expect(r.result).toMatchObject({ outcome: 'cut', fallbackIndex: 0 }); expect(r.text).toBe('раз '); expect(fake.calls).toHaveLength(1);
  });
  it('отмена обрывает запрос', async () => {
    fake.behaviors['smart-model'] = { hang: true };
    const p = generate({
      choice, body: { system: 's', messages: [{ role: 'user', parts: [{ type: 'text', text: 'q' }] }] },
      providers: () => fake, signal: ac.signal, raceOnDeadline: false,
      hooks: { onRequest: () => {}, onFirst: () => {}, onDelta: () => {} },
    });
    await vi.advanceTimersByTimeAsync(100); ac.abort();
    expect((await p).outcome).toBe('aborted'); expect(fake.calls[0]?.aborted).toBe(true);
  });
  it('отмена до начала — aborted без запросов', async () => {
    ac.abort();
    expect((await run()).result.outcome).toBe('aborted'); expect(fake.calls).toHaveLength(0);
  });
  it('запасная, совпадающая с основной, пробуется как обычная', async () => {
    const same: TextChoice = { primary: choice.primary, fallbacks: [choice.primary, choice.fallbacks[1]] };
    fake.behaviors['smart-model'] = { failBeforeFirst: true };
    const r = await run(same);
    expect(r.result).toMatchObject({ outcome: 'done', model: 'fake-backup', fallbackIndex: 2 }); expect(fake.calls.map((c) => c.model)).toEqual(['smart-model', 'smart-model', 'backup-model']);
  });
  it('onFailure: один вызов на каждую упавшую модель, пустой ответ тоже', async () => {
    fake.behaviors['smart-model'] = { failBeforeFirst: true }; fake.behaviors['fast-model'] = { empty: true };
    const r = await run();
    expect(r.result).toMatchObject({ outcome: 'done', model: 'fake-backup' });
    expect(r.failures.map(([k, i]) => [k, i])).toEqual([['fake-smart', 0], ['fake-fast', 1]]);
    expect(r.failures.every(([, , name]) => typeof name === 'string' && name !== '')).toBe(true);
  });
  it('onFailure не вызывается при отмене и при обрыве после первых слов', async () => {
    fake.behaviors['smart-model'] = { hang: true };
    const failures: [string, number, string][] = [];
    const p = generate({
      choice, body: { system: 's', messages: [{ role: 'user', parts: [{ type: 'text', text: 'q' }] }] },
      providers: () => fake, signal: ac.signal, raceOnDeadline: false,
      hooks: { onRequest: () => {}, onFirst: () => {}, onDelta: () => {}, onFailure: (m, i, err) => failures.push([m.key, i, (err as Error).constructor.name]) },
    });
    await vi.advanceTimersByTimeAsync(100); ac.abort();
    await p;
    expect(failures).toEqual([]);
    ac = new AbortController(); fake.behaviors['smart-model'] = { text: 'раз два три', failAfterChars: 4 };
    expect((await run()).failures).toEqual([]);
  });
});
