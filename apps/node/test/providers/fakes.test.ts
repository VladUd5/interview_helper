import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeSpeech } from '../../src/providers/speech-fake.js';
import { FakeText } from '../../src/providers/text-fake.js';
import { createProviders } from '../../src/providers/registry.js';
import type { SpeechProvider, SpeechSignal } from '../../src/providers/speech.js';
import { collectText, req } from '../helpers/text.js';

afterEach(() => vi.useRealTimers());

const open = (s: SpeechProvider, lane: 'me' | 'them', got: SpeechSignal[]) =>
  s.open({ lane, model: 'm', language: 'ru', terms: [], onSignal: (x) => got.push(x) });

describe('FakeSpeech', () => {
  it('сценарий речи идёт по записанному звуку', () => {
    const got: SpeechSignal[] = [];
    const s = open(new FakeSpeech([{ lane: 'them', atSec: 1, text: 'как дела?' }]), 'them', got);
    s.write(Buffer.alloc(32000 * 0.9)); expect(got).toEqual([]);
    s.write(Buffer.alloc(32000 * 0.2));
    expect(got.at(-1)).toMatchObject({ kind: 'piece', text: 'как дела?', startSec: 1, endSec: 1.6 });
    s.write(Buffer.alloc(32000 * 0.8)); expect(got.at(-1)).toEqual({ kind: 'pause' });
    s.write(Buffer.alloc(32000 * 0.8)); expect(got.at(-1)).toEqual({ kind: 'utterance_end' });
  });

  it('черновик идёт перед куском, уверенность 0.95', () => {
    const got: SpeechSignal[] = [];
    open(new FakeSpeech([{ lane: 'me', atSec: 0.5, text: 'раз два' }]), 'me', got).write(Buffer.alloc(16000));
    expect(got.map((g) => g.kind)).toEqual(['draft', 'piece']);
    expect(got[1]).toEqual({ kind: 'piece', text: 'раз два', confidence: 0.95, startSec: 0.5, endSec: 1.1 });
  });

  it('несколько реплик на дорожке срабатывают по atSec, чужая дорожка не слышит', () => {
    const got: SpeechSignal[] = [];
    const fake = new FakeSpeech([
      { lane: 'them', atSec: 5, text: 'поздно' },
      { lane: 'them', atSec: 1, text: 'рано' },
      { lane: 'me', atSec: 1, text: 'моё' },
    ]);
    open(fake, 'them', got).write(Buffer.alloc(32000 * 6));
    const pieces = got.filter((g) => g.kind === 'piece').map((g) => (g as { text: string }).text);
    expect(pieces).toEqual(['рано', 'поздно']);
  });

  it('streams(lane) возвращает все потоки по порядку; emit, bytes, closed', () => {
    const got: SpeechSignal[] = [];
    const fake = new FakeSpeech();
    const a = open(fake, 'me', got); const b = open(fake, 'me', got); open(fake, 'them', got);
    expect(fake.streams('me')).toHaveLength(2);
    expect(fake.streams('them')).toHaveLength(1);
    a.write(Buffer.alloc(100)); a.write(Buffer.alloc(50));
    expect(fake.streams('me')[0]?.bytes).toBe(150);
    fake.streams('me')[1]?.emit({ kind: 'pause' });
    expect(got).toEqual([{ kind: 'pause' }]);
    b.close();
    expect(fake.streams('me')[1]?.closed).toBe(true);
    expect(fake.streams('me')[0]?.closed).toBe(false);
  });
});

describe('FakeText', () => {
  it('подставная модель: первый фрагмент через 300 мс, отмена прекращает поток', async () => {
    vi.useFakeTimers(); const t = new FakeText(); const ac = new AbortController(); const out: string[] = [];
    const done = (async () => { for await (const e of t.stream(req('m', ac.signal))) if (e.type === 'delta') out.push(e.text); })().catch(() => {});
    await vi.advanceTimersByTimeAsync(299); expect(out).toEqual([]);
    await vi.advanceTimersByTimeAsync(1); expect(out).toHaveLength(1);
    ac.abort(); await vi.advanceTimersByTimeAsync(1000); await done;
    expect(out).toHaveLength(1); expect(t.calls[0]?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('по умолчанию: «Ответ <модель>» словами и usage в конце', async () => {
    vi.useFakeTimers(); const t0 = Date.now(); const t = new FakeText(); const evs: unknown[] = [];
    const done = (async () => { for await (const e of t.stream(req('smart-model'))) evs.push(e); })();
    await vi.advanceTimersByTimeAsync(300 + 20);
    await done;
    expect(evs).toEqual([
      { type: 'delta', text: 'Ответ ' }, { type: 'delta', text: 'smart-model' }, { type: 'usage', in: expect.any(Number), out: expect.any(Number) },
    ]);
    expect(t.calls[0]).toMatchObject({ model: 'smart-model', aborted: false, startedAt: t0 });
  });

  it('режимы сбоя', async () => {
    const t = new FakeText(); t.behaviors = { a: { failBeforeFirst: true }, b: { empty: true }, c: { text: 'раз два три', failAfterChars: 4 } };
    await expect(collectText(t, 'a')).rejects.toThrow();
    expect(await collectText(t, 'b')).toBe('');
    await expect(collectText(t, 'c')).rejects.toMatchObject({ partial: 'раз ' });
  });

  it('поведение «*» для остальных моделей, дельты склеиваются в текст', async () => {
    const t = new FakeText(); t.behaviors = { '*': { text: 'а  б в', firstTokenMs: 0, tokenMs: 0 }, x: { text: 'икс' } };
    expect(await collectText(t, 'any')).toBe('а  б в');
  });

  it('hang молчит до отмены', async () => {
    vi.useFakeTimers(); const t = new FakeText(); t.behaviors = { h: { hang: true } };
    const ac = new AbortController(); const out: string[] = [];
    const done = (async () => { for await (const e of t.stream(req('h', ac.signal))) out.push(e.type); })().catch(() => {});
    await vi.advanceTimersByTimeAsync(60_000); expect(out).toEqual([]);
    ac.abort(); await vi.advanceTimersByTimeAsync(0); await done;
    expect(t.calls[0]?.aborted).toBe(true);
  });
});

describe('createProviders', () => {
  it('по умолчанию подставные; сценарий читается из файла', async () => {
    const { speech, text } = createProviders({});
    expect(speech).toBeInstanceOf(FakeSpeech);
    expect(text('fake')).toBe(text('fake'));
    expect(text('fake')).toBeInstanceOf(FakeText);
    expect(() => text('nope')).toThrow();
  });
  it('неизвестный провайдер речи — ошибка', () => {
    expect(() => createProviders({ SPEECH_PROVIDER: 'nope' })).toThrow();
  });
  it('FAKE_SPEECH_SCRIPT', async () => {
    const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-'));
    const file = path.join(dir, 's.json');
    fs.writeFileSync(file, JSON.stringify([{ lane: 'me', atSec: 0.1, text: 'привет' }]));
    const got: SpeechSignal[] = [];
    open(createProviders({ FAKE_SPEECH_SCRIPT: file }).speech, 'me', got).write(Buffer.alloc(32000));
    fs.rmSync(dir, { recursive: true });
    expect(got.some((g) => g.kind === 'piece')).toBe(true);
  });
});
