import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import type { CoreApi, MeetingEventInput, Snapshot, TextModel } from '@ia/shared';
import { loadEngineConfig, type EngineConfig } from '../../src/config.js';
import { EMPTY_PROMPTS, type EngineDeps } from '../../src/engine/deps.js';
import type { AnswerReader, LaneHandle, UtteranceOut } from '../../src/engine/engine.js';
import { Meeting } from '../../src/engine/meeting.js';
import { FakeSpeech } from '../../src/providers/speech-fake.js';
import { FakeText } from '../../src/providers/text-fake.js';

const model = (key: string, name: string): TextModel => ({ key, provider: 'fake', model: name, reasoning: 'off', firstTokenDeadlineMs: 1000 });
const snapshot = {
  meetingId: 'm1', userId: 'u1', language: 'ru', context: { text: '', terms: [] },
  models: {
    speech: { key: 'fake-speech', provider: 'fake', model: 'm' },
    text: { primary: model('fake-smart', 'smart-model'), fallbacks: [model('fake-fast', 'fast-model')] },
    vision: { primary: model('fake-smart', 'smart-model'), fallbacks: [] }, fast: model('fake-fast', 'fast-model'),
  },
  settings: { dualAnswer: false },
} as unknown as Snapshot;

let fake: FakeText;
let speech: FakeSpeech;
let sink: MeetingEventInput[];
let out: UtteranceOut[];
let meeting: Meeting;
let handles: Record<'me' | 'them', LaneHandle>;

function make(over: Partial<EngineConfig> = {}): Meeting {
  const deps: EngineDeps = {
    core: {} as CoreApi, speech, text: () => fake, sink: { push: (e) => { sink.push(e); } },
    prompts: EMPTY_PROMPTS, config: { ...loadEngineConfig({}), earlyStart: true, ...over }, log: pino({ level: 'silent' }),
  };
  const m = new Meeting({ snapshot, autoAnswer: true, deps });
  handles = {
    me: m.attachLane('me', (u) => out.push(u), () => {}),
    them: m.attachLane('them', (u) => out.push(u), () => {}),
  };
  return m;
}
const last = (lane: 'me' | 'them') => speech.streams(lane).at(-1)!;
function piece(lane: 'me' | 'them', text: string): void {
  handles[lane].audio(Buffer.alloc(32000));
  last(lane).emit({ kind: 'piece', text, confidence: 0.9, startSec: 0, endSec: 0.5 });
}
const pause = (lane: 'me' | 'them'): void => last(lane).emit({ kind: 'pause' });
const end = (lane: 'me' | 'them'): void => last(lane).emit({ kind: 'utterance_end' });
const draft = (lane: 'me' | 'them', text: string): void => last(lane).emit({ kind: 'draft', text });
async function read(r: AnswerReader): Promise<string[]> { const o: string[] = []; for await (const s of r) o.push(s); return o; }
const joined = (a: string[]): string => a.join('');
const events = <T extends MeetingEventInput['type']>(type: T) =>
  sink.filter((e): e is Extract<MeetingEventInput, { type: T }> => e.type === type);
const service = () => events('service');

beforeEach(() => {
  vi.useFakeTimers();
  fake = new FakeText(); speech = new FakeSpeech(); sink = []; out = [];
  meeting = make();
});
afterEach(() => { meeting.close(); vi.useRealTimers(); });

describe('ранний старт', () => {
  it('модель стартует на паузе, объявление — на конце реплики', async () => {
    piece('them', 'Что такое индекс?'); pause('them');
    expect(fake.calls).toHaveLength(1); expect(out).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(800); end('them');
    expect(out.at(-1)).toMatchObject({ text: 'Что такое индекс?', autoTriggered: true });
    const r = read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(2000);
    expect(joined(await r)).toBe('Ответ smart-model'); expect(fake.calls).toHaveLength(1);
    const m = events('answer')[0]!.marks; expect(m.request! < m.confirm!).toBe(true); expect(m.request! - m.pause!).toBeLessThan(50);
  });
  it('первые слова готовы к приходу клиента: накопленное отдаётся сразу', async () => {
    piece('them', 'Что такое индекс?'); pause('them'); await vi.advanceTimersByTimeAsync(800); end('them');
    const got: string[] = []; const r = meeting.ask('', []); void (async () => { for await (const d of r) got.push(d); })();
    await vi.advanceTimersByTimeAsync(0); expect(got.length).toBeGreaterThan(0);
  });
  it('собеседник продолжил — подготовка отменена, клиент ничего не узнал', async () => {
    piece('them', 'Что такое индекс'); pause('them'); await vi.advanceTimersByTimeAsync(300);
    draft('them', 'и чем он');
    expect(fake.calls[0]!.aborted).toBe(true); expect(out).toHaveLength(0);
    expect(service().at(-1)).toMatchObject({ kind: 'prep_cancelled', data: { reason: 'speech' } }); expect(events('answer')).toHaveLength(0);
    piece('them', 'и чем он отличается от ключа?'); pause('them'); await vi.advanceTimersByTimeAsync(1000);
    expect(out.at(-1)).toMatchObject({ text: 'Что такое индекс и чем он отличается от ключа?', autoTriggered: true }); expect(fake.calls).toHaveLength(2);
  });
  it('подтверждение по таймеру через 1000 мс, если провайдер молчит', async () => {
    piece('them', 'Что такое индекс?'); pause('them');
    await vi.advanceTimersByTimeAsync(999); expect(out).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1); expect(out.at(-1)).toMatchObject({ autoTriggered: true });
  });
  it('таймер подтверждения настраивается', async () => {
    meeting.close(); meeting = make({ confirmTimerMs: 400 }); piece('them', 'Что такое индекс?'); pause('them');
    await vi.advanceTimersByTimeAsync(400); expect(out.at(-1)).toMatchObject({ autoTriggered: true });
  });
  it('не вопрос на паузе — модель не вызывается', () => { piece('them', 'угу'); pause('them'); expect(fake.calls).toHaveLength(0); });
  it('автоответ выключен — подготовки нет', () => {
    meeting.setAutoAnswer(false); piece('them', 'Что такое индекс?'); pause('them'); expect(fake.calls).toHaveLength(0);
  });
  it('подготовка не сбивает видимый ответ', async () => {
    fake.behaviors['smart-model'] = { firstTokenMs: 10, tokenMs: 500, text: 'долгий ответ из многих слов подряд' };
    const r1 = read(meeting.ask('Расскажи про GC', [])); await vi.advanceTimersByTimeAsync(600);
    piece('them', 'угу, а что ещё?'); pause('them'); await vi.advanceTimersByTimeAsync(200); draft('them', 'скажете');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(joined(await r1)).toBe('долгий ответ из многих слов подряд');
  });

  it('автоответ выключен во время подготовки вопроса — подготовка оборвана, причина auto_off, объявления нет', async () => {
    piece('them', 'Что такое индекс?'); pause('them'); await vi.advanceTimersByTimeAsync(300);
    meeting.setAutoAnswer(false);
    expect(fake.calls[0]!.aborted).toBe(true);
    expect(service().filter((e) => e.kind === 'prep_cancelled')).toEqual([expect.objectContaining({ data: { reason: 'auto_off' } })]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(out.at(-1)).toMatchObject({ autoTriggered: false });
    expect(events('request')).toHaveLength(0); expect(events('answer')).toHaveLength(0);
    expect(service().filter((e) => e.kind === 'prep_cancelled')).toHaveLength(1);
  });
  it('повторная пауза с тем же текстом ничего не меняет', async () => {
    piece('them', 'Что такое индекс?'); pause('them'); await vi.advanceTimersByTimeAsync(600); pause('them');
    expect(fake.calls).toHaveLength(1); expect(fake.calls[0]!.aborted).toBe(false); expect(service()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(399); expect(out).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1); expect(out.at(-1)).toMatchObject({ autoTriggered: true });
    expect(fake.calls).toHaveLength(1);
  });
  it('повторная пауза с другим текстом заменяет подготовку', async () => {
    piece('them', 'Что такое индекс?'); pause('them'); await vi.advanceTimersByTimeAsync(300);
    piece('them', 'И чем он полезен?'); pause('them');
    expect(fake.calls).toHaveLength(2); expect(fake.calls[0]!.aborted).toBe(true);
    expect(service().at(-1)).toMatchObject({ kind: 'prep_cancelled', data: { reason: 'replaced' } });
    expect(events('answer')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(999); expect(out).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(out.at(-1)).toMatchObject({ text: 'Что такое индекс? И чем он полезен?', autoTriggered: true });
  });
  it('закрытая реплика с другим текстом отменяет подготовку и идёт обычным путём', async () => {
    piece('them', 'Что такое индекс?'); pause('them');
    piece('them', 'И чем он полезен?'); end('them');
    expect(fake.calls[0]!.aborted).toBe(true);
    expect(service().find((e) => e.kind === 'prep_cancelled')).toMatchObject({ data: { reason: 'speech' } });
    expect(out.at(-1)).toMatchObject({ text: 'Что такое индекс? И чем он полезен?', autoTriggered: true });
    expect(fake.calls).toHaveLength(2);
  });
  it('быстрый ответ до подтверждения — объявление, клиент получает текст целиком', async () => {
    piece('them', 'Что такое индекс?'); pause('them');
    await vi.advanceTimersByTimeAsync(500);
    expect(events('answer')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(400); end('them');
    expect(out.at(-1)).toMatchObject({ autoTriggered: true });
    expect(events('request')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(4000); // the window counts from the announce, not from the end of the answer
    expect(events('answer')).toHaveLength(0);
    expect(joined(await read(meeting.ask('', [])))).toBe('Ответ smart-model');
    const a = events('answer');
    expect(a).toHaveLength(1); expect(a[0]).toMatchObject({ outcome: 'done' });
  });
  it('быстрый ответ до подтверждения, затем новые слова — answer не записан', async () => {
    piece('them', 'Что такое индекс'); pause('them');
    await vi.advanceTimersByTimeAsync(500);
    draft('them', 'и чем он');
    expect(service().at(-1)).toMatchObject({ kind: 'prep_cancelled', data: { reason: 'speech' } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(events('answer')).toHaveLength(0); expect(events('request')).toHaveLength(0);
  });
  it('earlyStart выключен — ход объявляется на конце реплики, как раньше', async () => {
    meeting.close(); meeting = make({ earlyStart: false });
    piece('them', 'Что такое индекс?'); pause('them'); expect(fake.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1500); expect(out).toHaveLength(0);
    end('them'); expect(out.at(-1)).toMatchObject({ autoTriggered: true }); expect(fake.calls).toHaveLength(1);
  });
});
