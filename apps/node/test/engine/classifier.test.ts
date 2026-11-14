import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import type { CoreApi, MeetingEventInput, Snapshot, TextModel } from '@ia/shared';
import { loadEngineConfig, type EngineConfig } from '../../src/config.js';
import { EMPTY_PROMPTS, type EngineDeps } from '../../src/engine/deps.js';
import type { AnswerReader, LaneHandle, UtteranceOut } from '../../src/engine/engine.js';
import { classify } from '../../src/engine/classifier.js';
import { Meeting } from '../../src/engine/meeting.js';
import { CheckGate } from '../../src/engine/prep.js';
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


const prompts = { ...EMPTY_PROMPTS, classifier: 'CLASSIFIER PROMPT' };
const fastModel = snapshot.models.fast;
const cls = (text: string, signal?: AbortSignal): Promise<boolean> =>
  classify({ text, fast: fastModel, providers: () => fake, prompts, timeoutMs: 400, signal });
const UNSURE = 'Мы используем Kafka для очередей сообщений';

beforeEach(() => {
  vi.useFakeTimers();
  fake = new FakeText(); speech = new FakeSpeech(); sink = []; out = [];
  meeting = make();
});
afterEach(() => { meeting.close(); vi.useRealTimers(); });

describe('classify', () => {
  it.each([['yes', true], ['Да.', true], ['no', false], ['maybe', false]])('ответ «%s» → %s', async (text, want) => {
    fake.behaviors['fast-model'] = { firstTokenMs: 50, text }; const p = cls('Мы используем Kafka для очередей');
    await vi.advanceTimersByTimeAsync(400); expect(await p).toBe(want);
  });
  it('срок 400 мс и ошибка дают false, запрос оборван', async () => {
    fake.behaviors['fast-model'] = { hang: true }; const p = cls('x'); await vi.advanceTimersByTimeAsync(400);
    expect(await p).toBe(false); expect(fake.calls[0]!.aborted).toBe(true);
    fake.behaviors['fast-model'] = { failBeforeFirst: true }; const q = cls('x'); await vi.advanceTimersByTimeAsync(300); expect(await q).toBe(false);
  });
  it('запрос проверки: инструкция, 3 токена, без рассуждений', async () => {
    const p = cls('текст'); await vi.advanceTimersByTimeAsync(400); await p;
    expect(fake.calls[0]!.req).toMatchObject({ system: prompts.classifier, maxTokens: 3, reasoning: 'off' });
  });
  it('внешний сигнал обрывает запрос, ответ false', async () => {
    fake.behaviors['fast-model'] = { hang: true }; const ac = new AbortController(); const p = cls('x', ac.signal);
    ac.abort(); expect(await p).toBe(false); expect(fake.calls[0]!.aborted).toBe(true);
  });
});

describe('сбои проверки видны в журнале', () => {
  const SECRET = 'СЕКРЕТНЫЙ ТЕКСТ РЕПЛИКИ';
  let lines: Record<string, unknown>[];
  const log = (): pino.Logger => pino({ level: 'debug' }, { write: (l: string) => { lines.push(JSON.parse(l)); } });
  const check = (signal?: AbortSignal): Promise<boolean> =>
    classify({ text: SECRET, fast: fastModel, providers: () => fake, prompts, timeoutMs: 400, signal, log: log(), meetingId: 'm1' });
  beforeEach(() => { lines = []; });
  it('ошибка запроса — warn с id встречи, ключом модели и классом ошибки, без текста', async () => {
    fake.behaviors['fast-model'] = { failBeforeFirst: true, firstTokenMs: 10 }; const p = check(); await vi.advanceTimersByTimeAsync(50);
    expect(await p).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 40, meetingId: 'm1', model: 'fake-fast', error: 'FakeTextError' });
    expect(JSON.stringify(lines)).not.toContain(SECRET);
  });
  it('срок — debug, без текста', async () => {
    fake.behaviors['fast-model'] = { hang: true }; const p = check(); await vi.advanceTimersByTimeAsync(400);
    expect(await p).toBe(false);
    expect(lines.map((l) => l.level)).toEqual([20]); expect(lines[0]).toMatchObject({ model: 'fake-fast' });
    expect(JSON.stringify(lines)).not.toContain(SECRET);
  });
  it('внешний обрыв ничего не пишет', async () => {
    fake.behaviors['fast-model'] = { hang: true }; const ac = new AbortController(); const p = check(ac.signal); ac.abort();
    expect(await p).toBe(false); expect(lines).toEqual([]);
  });
});

describe('проверка сомнительных реплик во встрече', () => {
  beforeEach(() => { meeting.close(); meeting = make({ classifierEnabled: true }); });
  it('сомнительная реплика, проверка «да» — объявление', async () => {
    fake.behaviors['fast-model'] = { firstTokenMs: 100, text: 'yes' };
    piece('them', UNSURE); pause('them'); await vi.advanceTimersByTimeAsync(1000);
    expect(out.at(-1)).toMatchObject({ verdict: 'question', autoTriggered: true });
    expect(events('utterance').at(-1)).toMatchObject({ verdict: 'question' });
    const m = events('request'); expect(m).toHaveLength(1);
  });
  it('проверка «да»: отметка decision — момент ответа проверки', async () => {
    fake.behaviors['fast-model'] = { firstTokenMs: 100, text: 'yes' };
    piece('them', UNSURE); pause('them'); await vi.advanceTimersByTimeAsync(1000);
    const r = read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(2000); await r;
    const mk = events('answer')[0]!.marks; expect(mk.decision! - mk.pause!).toBeGreaterThanOrEqual(100); expect(mk.decision! - mk.pause!).toBeLessThan(150);
  });
  it('проверка «нет» — подготовка отменена', async () => {
    fake.behaviors['fast-model'] = { firstTokenMs: 100, text: 'no' };
    piece('them', UNSURE); pause('them'); await vi.advanceTimersByTimeAsync(1000);
    expect(out.at(-1)).toMatchObject({ verdict: 'unsure', autoTriggered: false });
    expect(service().at(-1)).toMatchObject({ kind: 'prep_cancelled', data: { reason: 'classifier' } });
    expect(fake.calls.find((c) => c.model === 'smart-model')!.aborted).toBe(true);
    expect(events('request')).toHaveLength(0); expect(events('answer')).toHaveLength(0);
  });
  it('реплика закрылась раньше ответа проверки — выдача ждёт', async () => {
    fake.behaviors['fast-model'] = { firstTokenMs: 300, text: 'yes' };
    piece('them', UNSURE); pause('them'); await vi.advanceTimersByTimeAsync(100); end('them');
    expect(out).toHaveLength(0); expect(events('utterance')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(250); expect(out.at(-1)).toMatchObject({ autoTriggered: true });
  });
  it('порядок реплик дорожки сохраняется: следующая ждёт предыдущую', async () => {
    fake.behaviors['fast-model'] = { firstTokenMs: 300, text: 'no' };
    piece('them', UNSURE); pause('them'); await vi.advanceTimersByTimeAsync(100); end('them');
    piece('them', 'угу'); end('them');
    expect(out).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(250); expect(out.map((o) => o.text)).toEqual([UNSURE, 'угу']);
  });
  it('новые слова обрывают и подготовку, и проверку', async () => {
    fake.behaviors['fast-model'] = { firstTokenMs: 300, text: 'yes' };
    piece('them', UNSURE); pause('them'); await vi.advanceTimersByTimeAsync(100); draft('them', 'и ещё');
    const f = fake.calls.find((c) => c.model === 'fast-model')!; expect(f.aborted).toBe(true);
    expect(service().at(-1)).toMatchObject({ kind: 'prep_cancelled', data: { reason: 'speech' } });
  });
  it('новые слова после закрытия реплики проверку не обрывают: реплика ждёт ответа', async () => {
    fake.behaviors['fast-model'] = { firstTokenMs: 300, text: 'yes' };
    piece('them', UNSURE); pause('them'); await vi.advanceTimersByTimeAsync(100); end('them');
    await vi.advanceTimersByTimeAsync(50); draft('them', 'новые слова');
    expect(fake.calls.find((c) => c.model === 'fast-model')!.aborted).toBe(false);
    expect(fake.calls.find((c) => c.model === 'smart-model')!.aborted).toBe(false);
    expect(out).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ text: UNSURE, verdict: 'question', autoTriggered: true });
    expect(service().filter((e) => e.kind === 'prep_cancelled')).toHaveLength(0);
    expect(events('request')).toHaveLength(1);
  });
  it('закрытая реплика, новые слова, проверка «нет» — реплика выходит как unsure', async () => {
    fake.behaviors['fast-model'] = { firstTokenMs: 300, text: 'no' };
    piece('them', UNSURE); pause('them'); await vi.advanceTimersByTimeAsync(100); end('them');
    await vi.advanceTimersByTimeAsync(50); draft('them', 'новые слова'); await vi.advanceTimersByTimeAsync(200);
    expect(out.at(-1)).toMatchObject({ verdict: 'unsure', autoTriggered: false });
    expect(service().at(-1)).toMatchObject({ data: { reason: 'classifier' } });
  });
  it('текст закрытой реплики отличается от текста паузы, вердикт unsure — проверка на закрытии, прежняя оборвана', async () => {
    fake.behaviors['fast-model'] = { firstTokenMs: 300, text: 'yes' };
    const closed = `${UNSURE} и Redis для кеша`;
    piece('them', UNSURE); pause('them'); await vi.advanceTimersByTimeAsync(100);
    piece('them', 'и Redis для кеша'); end('them');
    const fastCalls = (): typeof fake.calls => fake.calls.filter((c) => c.model === 'fast-model');
    expect(fastCalls()).toHaveLength(2); expect(fastCalls()[0]!.aborted).toBe(true); expect(fastCalls()[1]!.aborted).toBe(false);
    expect(fastCalls()[1]!.req.messages[0]!.parts[0]).toMatchObject({ text: closed });
    expect(service().filter((e) => e.kind === 'prep_cancelled')).toEqual([expect.objectContaining({ data: { reason: 'speech' } })]);
    expect(out).toHaveLength(0); // the closed utterance waits for the new check
    await vi.advanceTimersByTimeAsync(300);
    expect(out.at(-1)).toMatchObject({ text: closed, verdict: 'question', autoTriggered: true });
    expect(events('request')).toHaveLength(1); expect(events('request')[0]).toMatchObject({ text: closed });
    const smart = fake.calls.filter((c) => c.model === 'smart-model');
    expect(smart).toHaveLength(2); expect(smart[0]!.aborted).toBe(true); expect(smart[1]!.aborted).toBe(false);
  });
  it('закрытие встречи: ожидающая реплика попадает в ленту, проверка оборвана, таймеров нет', async () => {
    fake.behaviors['fast-model'] = { hang: true };
    piece('them', UNSURE); pause('them'); await vi.advanceTimersByTimeAsync(100); end('them');
    expect(events('utterance')).toHaveLength(0);
    meeting.close();
    expect(events('utterance')).toHaveLength(1);
    expect(events('utterance')[0]).toMatchObject({ lane: 'them', text: UNSURE, verdict: 'unsure' });
    expect(events('request')).toHaveLength(0); expect(events('answer')).toHaveLength(0);
    expect(fake.calls.find((c) => c.model === 'fast-model')!.aborted).toBe(true);
    expect(fake.calls.find((c) => c.model === 'smart-model')!.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(0); // the aborted check clears its own timer one microtask later
    expect(vi.getTimerCount()).toBe(0);
  });
  it('закрытие встречи: подготовка и таймер подтверждения сняты, ни answer, ни request', async () => {
    fake.behaviors['fast-model'] = { hang: true };
    piece('them', UNSURE); pause('them'); await vi.advanceTimersByTimeAsync(100);
    meeting.close();
    expect(fake.calls.find((c) => c.model === 'smart-model')!.aborted).toBe(true);
    expect(events('answer')).toHaveLength(0); expect(events('request')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(0); // the aborted check clears its own timer one microtask later
    expect(vi.getTimerCount()).toBe(0);
  });
  it('запрос клиента обрывает проверку, подготовка — ask', async () => {
    fake.behaviors['fast-model'] = { firstTokenMs: 300, text: 'yes' };
    piece('them', UNSURE); pause('them'); await vi.advanceTimersByTimeAsync(100);
    void read(meeting.ask('другой вопрос', []));
    expect(fake.calls.find((c) => c.model === 'fast-model')!.aborted).toBe(true);
    expect(service().find((e) => e.kind === 'prep_cancelled')).toMatchObject({ data: { reason: 'ask' } });
  });
  it('автоответ выключен во время подготовки — подготовка и проверка оборваны сразу, причина auto_off', async () => {
    fake.behaviors['fast-model'] = { firstTokenMs: 300, text: 'yes' };
    piece('them', UNSURE); pause('them'); await vi.advanceTimersByTimeAsync(100);
    meeting.setAutoAnswer(false);
    expect(fake.calls.find((c) => c.model === 'fast-model')!.aborted).toBe(true);
    expect(fake.calls.find((c) => c.model === 'smart-model')!.aborted).toBe(true);
    expect(service().filter((e) => e.kind === 'prep_cancelled')).toEqual([expect.objectContaining({ data: { reason: 'auto_off' } })]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(out.at(-1)).toMatchObject({ text: UNSURE, autoTriggered: false });
    expect(events('request')).toHaveLength(0); expect(events('answer')).toHaveLength(0);
    expect(service().filter((e) => e.kind === 'prep_cancelled')).toHaveLength(1);
  });
  it('проверка выключена — быстрая модель не вызывается', async () => {
    meeting.close(); meeting = make({ classifierEnabled: false }); piece('them', UNSURE); pause('them');
    await vi.advanceTimersByTimeAsync(1000); expect(fake.calls).toHaveLength(0); expect(out.at(-1)).toMatchObject({ autoTriggered: false });
  });
  it('автоответ выключен — проверки нет', async () => {
    meeting.setAutoAnswer(false); piece('them', UNSURE); pause('them');
    await vi.advanceTimersByTimeAsync(1000); expect(fake.calls).toHaveLength(0);
  });
  it('earlyStart выключен — проверка на подтверждении, «да»', async () => {
    meeting.close(); meeting = make({ earlyStart: false }); fake.behaviors['fast-model'] = { firstTokenMs: 100, text: 'yes' };
    piece('them', UNSURE); pause('them'); expect(fake.calls).toHaveLength(0); end('them');
    expect(out).toHaveLength(0); await vi.advanceTimersByTimeAsync(100);
    expect(out.at(-1)).toMatchObject({ verdict: 'question', autoTriggered: true });
  });
  it('earlyStart выключен — «нет»', async () => {
    meeting.close(); meeting = make({ earlyStart: false }); fake.behaviors['fast-model'] = { firstTokenMs: 100, text: 'no' };
    piece('them', UNSURE); end('them'); await vi.advanceTimersByTimeAsync(100);
    expect(out.at(-1)).toMatchObject({ verdict: 'unsure', autoTriggered: false });
    expect(service().at(-1)).toMatchObject({ data: { reason: 'classifier' } });
  });
  it('повторная пауза с тем же текстом после «нет» проверку не повторяет', async () => {
    fake.behaviors['fast-model'] = { firstTokenMs: 100, text: 'no' };
    piece('them', UNSURE); pause('them'); await vi.advanceTimersByTimeAsync(300); pause('them');
    expect(fake.calls.filter((c) => c.model === 'fast-model' && c.req.maxTokens === 3)).toHaveLength(1);
    expect(fake.calls.filter((c) => c.model === 'smart-model')).toHaveLength(1);
  });
});

describe('CheckGate: сбой обратного вызова', () => {
  it('исключение в onResult не становится необработанным отказом, onSettled всё равно вызывается, в журнале warn', async () => {
    const lines: Record<string, unknown>[] = [];
    const log = pino({ level: 'debug' }, { write: (l: string) => { lines.push(JSON.parse(l)); } });
    vi.useRealTimers(); // an unhandled rejection is reported on a later tick of the real loop
    const rejections: unknown[] = []; const onRej = (e: unknown): void => { rejections.push(e); };
    process.on('unhandledRejection', onRej);
    try {
      const gate = new CheckGate(log); let settled = 0;
      gate.start('текст', () => Promise.resolve(true), () => { throw new TypeError('boom: секрет'); }, () => { settled++; });
      await new Promise((r) => setImmediate(r));
      expect(rejections).toEqual([]); expect(settled).toBe(1);
      expect(lines).toHaveLength(1); expect(lines[0]).toMatchObject({ level: 40, error: 'TypeError' });
      expect(JSON.stringify(lines)).not.toContain('секрет');
    } finally { process.off('unhandledRejection', onRej); }
  });
});

describe('CheckGate', () => {
  it('сравнивает текст через normalizeText', async () => {
    const gate = new CheckGate();
    let release = (_: boolean): void => {};
    gate.start('Мы используем Kafka', () => new Promise<boolean>((r) => { release = r; }), () => {}, () => {});
    expect(gate.pendingFor('  мы используем   KAFKA ')).toBe(true);
    release(true); await Promise.resolve(); await Promise.resolve();
    expect(gate.answer('мы используем kafka')).toBe(true);
  });
});
