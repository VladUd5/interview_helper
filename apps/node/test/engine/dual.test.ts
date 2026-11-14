import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import type { CoreApi, MeetingEventInput, Snapshot, TextChoice, TextModel } from '@ia/shared';
import { loadEngineConfig } from '../../src/config.js';
import { EMPTY_PROMPTS, type EngineDeps } from '../../src/engine/deps.js';
import type { AnswerReader, LaneHandle } from '../../src/engine/engine.js';
import { DUAL_SEPARATOR, generateDual, type GenerationHooks, type GenerationResult } from '../../src/engine/generation.js';
import { Meeting } from '../../src/engine/meeting.js';
import { FakeSpeech } from '../../src/providers/speech-fake.js';
import { FakeText } from '../../src/providers/text-fake.js';
import type { TextEvent, TextProvider, TextRequest } from '../../src/providers/text.js';

const model = (key: string, name: string): TextModel => ({ key, provider: 'fake', model: name, reasoning: 'off', firstTokenDeadlineMs: 3000 });
const choiceOf = (a: string, ...rest: string[]): TextChoice => ({ primary: model(a, a), fallbacks: rest.map((r) => model(r, r)) as TextChoice['fallbacks'] });
const fastModel = model('fake-fast', 'fast-model');
const body = { system: 's', messages: [{ role: 'user' as const, parts: [{ type: 'text' as const, text: 'q' }] }] };

describe('generateDual', () => {
  let fake: FakeText;
  beforeEach(() => { vi.useFakeTimers(); fake = new FakeText(); });
  afterEach(() => { vi.useRealTimers(); });

  const log: string[] = [];
  let text = '';
  function runDual(over: { main?: TextChoice; signal?: AbortSignal; hooks?: Partial<GenerationHooks>; provider?: TextProvider } = {}): Promise<{ result: GenerationResult; text: string }> {
    text = ''; log.length = 0;
    return generateDual({
      short: { model: fastModel, body: { ...body, maxTokens: 120 } },
      main: { choice: over.main ?? choiceOf('smart-model', 'backup-model'), body },
      providers: () => over.provider ?? fake, signal: over.signal ?? new AbortController().signal, raceOnDeadline: true,
      hooks: {
        onRequest: (m, i) => { log.push(`request:${m.model}:${i}`); },
        onFirst: (m, i) => { log.push(`first:${m.model}:${i}`); },
        onFailure: (m, i) => { log.push(`failure:${m.model}:${i}`); },
        onDelta: (t) => { text += t; },
        ...over.hooks,
      },
    }).then((result) => ({ result, text }));
  }

  it('короткий, разделитель, подробный', async () => {
    fake.behaviors['fast-model'] = { firstTokenMs: 100, text: 'Кратко.' }; fake.behaviors['smart-model'] = { firstTokenMs: 150, text: 'Подробно и долго.' };
    const t0 = Date.now(); const p = runDual(); await vi.advanceTimersByTimeAsync(3000);
    expect((await p).text).toBe('Кратко.' + DUAL_SEPARATOR + 'Подробно и долго.'); expect(fake.calls.map((c) => c.startedAt)).toEqual([t0, t0]);
  });
  it('короткий запрос: лимит 120 токенов', async () => {
    const p = runDual(); await vi.advanceTimersByTimeAsync(3000); await p;
    expect(fake.calls.find((c) => c.model === 'fast-model')!.req.maxTokens).toBe(120);
  });
  it('подробный быстрее короткого — ждёт, порядок тот же', async () => {
    fake.behaviors['fast-model'] = { firstTokenMs: 500, text: 'Кратко.' }; fake.behaviors['smart-model'] = { firstTokenMs: 100, text: 'Подробно.' };
    const p = runDual(); await vi.advanceTimersByTimeAsync(3000);
    const r = await p; expect(r.text).toBe('Кратко.' + DUAL_SEPARATOR + 'Подробно.'); expect(r.result).toMatchObject({ outcome: 'done', model: 'smart-model' });
    expect(log.filter((l) => l.startsWith('first'))).toEqual(['first:smart-model:0']);
  });
  it('первым фрагментом считается фрагмент короткого', async () => {
    fake.behaviors['fast-model'] = { firstTokenMs: 100 }; fake.behaviors['smart-model'] = { firstTokenMs: 150 };
    const p = runDual(); await vi.advanceTimersByTimeAsync(3000); await p;
    expect(log.filter((l) => l.startsWith('first'))[0]).toBe('first:fast-model:-1');
    expect(log.filter((l) => l.startsWith('request'))).toEqual(['request:smart-model:0']);
  });
  it('короткий упал — только подробный, без разделителя', async () => {
    fake.behaviors['fast-model'] = { failBeforeFirst: true }; const p = runDual(); await vi.advanceTimersByTimeAsync(3000);
    expect((await p).text).toBe('Ответ smart-model'); expect(log).toContain('failure:fast-model:-1');
  });
  it('короткий пуст — разделителя нет', async () => {
    fake.behaviors['fast-model'] = { empty: true }; const p = runDual(); await vi.advanceTimersByTimeAsync(3000);
    expect((await p).text).toBe('Ответ smart-model'); expect(log).toContain('failure:fast-model:-1');
  });
  it('подробный недоступен, короткий есть — исход cut', async () => {
    fake.behaviors['fast-model'] = { text: 'Кратко.' };
    for (const m of ['smart-model', 'backup-model', 'backup2-model']) fake.behaviors[m] = { failBeforeFirst: true };
    const p = runDual({ main: choiceOf('smart-model', 'backup-model', 'backup2-model') }); await vi.advanceTimersByTimeAsync(10_000);
    const r = await p; expect(r.result.outcome).toBe('cut'); expect(r.text.startsWith('Кратко.')).toBe(true);
  });
  it('оба недоступны — failed', async () => {
    fake.behaviors['*'] = { failBeforeFirst: true }; const p = runDual(); await vi.advanceTimersByTimeAsync(10_000);
    expect((await p).result.outcome).toBe('failed');
  });
  it('исход ждёт короткий: подробный упал рано, короткий ещё идёт', async () => {
    fake.behaviors['fast-model'] = { firstTokenMs: 2000, text: 'Кратко.' }; fake.behaviors['*'] = { failBeforeFirst: true, firstTokenMs: 100 };
    let settled = false; const p = runDual().then((r) => { settled = true; return r; });
    await vi.advanceTimersByTimeAsync(1000); expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2000); expect((await p).result.outcome).toBe('cut');
  });
  it('внешний обрыв посреди ответа — оба запроса прерваны, таймеров нет', async () => {
    fake.behaviors['fast-model'] = { text: 'Кратко и ещё слова', tokenMs: 300 }; fake.behaviors['smart-model'] = { firstTokenMs: 200, text: 'Долго долго долго', tokenMs: 300 };
    const ac = new AbortController(); const p = runDual({ signal: ac.signal });
    await vi.advanceTimersByTimeAsync(450); ac.abort();
    expect((await p).result.outcome).toBe('aborted');
    expect(fake.calls.map((c) => c.aborted)).toEqual([true, true]); expect(vi.getTimerCount()).toBe(0);
  });

  /** The fast model emits `said` and then stalls until aborted; other models go to the fake. */
  function stallingFast(said: string): { provider: TextProvider; aborted: () => boolean } {
    let aborted = false;
    const provider: TextProvider = {
      stream(req: TextRequest): AsyncIterable<TextEvent> {
        if (req.model !== 'fast-model') return fake.stream(req);
        return (async function* () {
          yield { type: 'delta', text: said } as TextEvent;
          await new Promise<void>((_, reject) => {
            req.signal.addEventListener('abort', () => { aborted = true; reject(new DOMException('aborted', 'AbortError')); }, { once: true });
          });
        })();
      },
    };
    return { provider, aborted: () => aborted };
  }

  it('короткий завис с самого начала — подробный идёт один после срока', async () => {
    fake.behaviors['fast-model'] = { hang: true }; fake.behaviors['smart-model'] = { firstTokenMs: 150 };
    const p = runDual();
    await vi.advanceTimersByTimeAsync(2900); expect(text).toBe('');
    await vi.advanceTimersByTimeAsync(300);
    const r = await p; expect(r.text).toBe('Ответ smart-model'); expect(r.result.outcome).toBe('done');
    expect(log).toContain('failure:fast-model:-1'); expect(fake.calls.find((c) => c.model === 'fast-model')!.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('короткий выдал текст и замолчал — короткий, разделитель, подробный', async () => {
    fake.behaviors['smart-model'] = { firstTokenMs: 150 };
    const s = stallingFast('Кратко.'); const p = runDual({ provider: s.provider });
    await vi.advanceTimersByTimeAsync(2900); expect(text).toBe('Кратко.');
    await vi.advanceTimersByTimeAsync(300);
    const r = await p; expect(r.text).toBe('Кратко.' + DUAL_SEPARATOR + 'Ответ smart-model');
    expect(log).toContain('failure:fast-model:-1'); expect(s.aborted()).toBe(true); expect(vi.getTimerCount()).toBe(0);
  });
  it('подробный бросил исключение — короткий прерван и завершён до возврата', async () => {
    fake.behaviors['fast-model'] = { text: 'Кратко и ещё слова', tokenMs: 300 };
    const p = runDual({ hooks: { onRequest: (m) => { if (m.model === 'smart-model') throw new Error('boom'); } } });
    const rejected = expect(p).rejects.toThrow('boom'); await vi.advanceTimersByTimeAsync(10); await rejected;
    const written = text; await vi.advanceTimersByTimeAsync(5000);
    expect(text).toBe(written); expect(fake.calls.every((c) => c.aborted)).toBe(true); expect(vi.getTimerCount()).toBe(0);
  });
  it('хук бросил на разделителе — подробный прерван, исключение наружу', async () => {
    fake.behaviors['fast-model'] = { firstTokenMs: 100, text: 'Кратко.' }; fake.behaviors['smart-model'] = { firstTokenMs: 150, text: 'Долго долго', tokenMs: 300 };
    const p = runDual({ hooks: { onDelta: (t) => { if (t === DUAL_SEPARATOR) throw new Error('boom'); text += t; } } });
    const rejected = expect(p).rejects.toThrow('boom'); await vi.advanceTimersByTimeAsync(5000); await rejected;
    expect(fake.calls.find((c) => c.model === 'smart-model')!.aborted).toBe(true); expect(vi.getTimerCount()).toBe(0);
  });
  it('внешний обрыв при удержанных фрагментах подробного — ничего не выдаётся после обрыва', async () => {
    fake.behaviors['fast-model'] = { text: 'Кратко и ещё слова', tokenMs: 300 }; fake.behaviors['smart-model'] = { firstTokenMs: 100, text: 'Подробно и долго и ещё много', tokenMs: 300 };
    const ac = new AbortController(); const p = runDual({ signal: ac.signal });
    await vi.advanceTimersByTimeAsync(450); ac.abort(); const atAbort = text;
    expect((await p).result.outcome).toBe('aborted'); await vi.advanceTimersByTimeAsync(5000);
    expect(text).toBe(atAbort); expect(text).not.toContain('Подробно'); expect(vi.getTimerCount()).toBe(0);
  });
  it('короткий упал после текста — onFailure, затем разделитель и подробный', async () => {
    fake.behaviors['fast-model'] = { text: 'Кратко.', failAfterChars: 4 };
    const p = runDual(); await vi.advanceTimersByTimeAsync(3000);
    expect((await p).text).toBe('Крат' + DUAL_SEPARATOR + 'Ответ smart-model'); expect(log).toContain('failure:fast-model:-1');
  });
});

describe('встреча с двумя ответами', () => {
  let fake: FakeText; let speech: FakeSpeech; let sink: MeetingEventInput[]; let meeting: Meeting;
  let handles: Record<'me' | 'them', LaneHandle>;
  const snapshot = {
    meetingId: 'm1', userId: 'u1', language: 'ru', context: { text: '', terms: [] },
    models: {
      speech: { key: 'fake-speech', provider: 'fake', model: 'm' },
      text: { primary: model('fake-smart', 'smart-model'), fallbacks: [] }, vision: { primary: model('fake-smart', 'smart-model'), fallbacks: [] }, fast: fastModel,
    },
    settings: { dualAnswer: true },
  } as unknown as Snapshot;
  function make(dual: boolean, autoAnswer = true, prompts = EMPTY_PROMPTS): Meeting {
    const deps: EngineDeps = {
      core: {} as CoreApi, speech, text: () => fake, sink: { push: (e) => { sink.push(e); } },
      prompts, config: { ...loadEngineConfig({}), earlyStart: false }, log: pino({ level: 'silent' }),
    };
    const m = new Meeting({ snapshot: { ...snapshot, settings: { dualAnswer: dual } } as Snapshot, autoAnswer, deps });
    handles = { me: m.attachLane('me', () => {}, () => {}), them: m.attachLane('them', () => {}, () => {}) };
    return m;
  }
  async function read(r: AnswerReader): Promise<string> { let o = ''; for await (const s of r) o += s; return o; }
  function say(text: string): void {
    handles.them.audio(Buffer.alloc(32000));
    const s = speech.streams('them').at(-1)!;
    s.emit({ kind: 'piece', text, confidence: 0.9, startSec: 0, endSec: 0.5 }); s.emit({ kind: 'utterance_end' });
  }
  beforeEach(() => { vi.useFakeTimers(); fake = new FakeText(); speech = new FakeSpeech(); sink = []; });
  afterEach(() => { meeting?.close(); vi.useRealTimers(); });

  it('настройка включает два ответа для автоответа, запрос с текстом — один', async () => {
    meeting = make(true); say('Что такое индекс?');
    const a = read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(3000);
    expect(fake.calls).toHaveLength(2); expect(await a).toBe('Ответ fast-model' + DUAL_SEPARATOR + 'Ответ smart-model');
    const b = read(meeting.ask('Объясни короче', [])); await vi.advanceTimersByTimeAsync(3000); await b; expect(fake.calls).toHaveLength(3);
  });
  it('короткий запрос несёт инструкцию short, подробный — нет', async () => {
    meeting = make(true, true, { ...EMPTY_PROMPTS, short: 'SHORT-INSTRUCTION-XYZ' }); say('Что такое индекс?');
    const a = read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(3000); await a;
    const userText = (model: string): string => fake.calls.find((c) => c.model === model)!.req.messages
      .flatMap((m) => m.parts.map((p) => (p.type === 'text' ? p.text : ''))).join('\n');
    expect(userText('fast-model')).toContain('## Задание\nSHORT-INSTRUCTION-XYZ');
    expect(userText('smart-model')).not.toContain('SHORT-INSTRUCTION-XYZ');
  });
  it('«Спросить» без автоответа — два запроса', async () => {
    meeting = make(true, false); say('Что такое индекс?');
    const a = read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(3000); await a; expect(fake.calls).toHaveLength(2);
  });
  it('настройка выключена — один запрос', async () => {
    meeting = make(false); say('Что такое индекс?');
    const a = read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(3000); await a; expect(fake.calls).toHaveLength(1);
  });
  it('отметка modelFirst — первый фрагмент подробной модели, а не короткой', async () => {
    fake.behaviors['fast-model'] = { firstTokenMs: 100 }; fake.behaviors['smart-model'] = { firstTokenMs: 900 };
    meeting = make(true); say('Что такое индекс?');
    const a = read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(3000); await a;
    const answer = sink.find((e) => e.type === 'answer');
    if (answer?.type !== 'answer') throw new Error('no answer');
    const { request, modelFirst } = answer.marks;
    expect(modelFirst! - request!).toBe(900);
  });
  it('закрытие встречи посреди ответа обрывает оба запроса', async () => {
    fake.behaviors['*'] = { text: 'много слов в ответе подряд', tokenMs: 200 };
    meeting = make(true); say('Что такое индекс?'); void read(meeting.ask('', [])).catch(() => {});
    await vi.advanceTimersByTimeAsync(700); meeting.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.calls.map((c) => c.aborted)).toEqual([true, true]); expect(vi.getTimerCount()).toBe(0);
  });
});
