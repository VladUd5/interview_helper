import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import type { MeetingEventInput, Snapshot } from '@ia/shared';
import { loadEngineConfig } from '../../src/config.js';
import { MemoryCore } from '../../src/core/memory-core.js';
import { EMPTY_PROMPTS, type EngineDeps } from '../../src/engine/deps.js';
import { EngineError, type AnswerReader, type ImageIn, type LaneHandle } from '../../src/engine/engine.js';
import { Meeting } from '../../src/engine/meeting.js';
import { FakeSpeech } from '../../src/providers/speech-fake.js';
import { FakeText } from '../../src/providers/text-fake.js';

const prompts = { ...EMPTY_PROMPTS, screenshot: 'ИНСТРУКЦИЯ-СКРИНШОТ', auto: 'ИНСТРУКЦИЯ-АВТО' };
const jpeg = (n: number): ImageIn => ({ mime: 'image/jpeg', data: Buffer.alloc(10, n) });

let fake: FakeText;
let speech: FakeSpeech;
let core: MemoryCore;
let sink: MeetingEventInput[];
let meeting: Meeting;
let them: LaneHandle;

async function make(settings: Partial<Snapshot['settings']> = {}): Promise<Meeting> {
  const snapshot = await core.openMeeting({ userId: 'u1', title: 't' });
  snapshot.settings = { ...snapshot.settings, ...settings };
  const deps: EngineDeps = {
    core, speech, text: () => fake, sink: { push: (e) => { sink.push(e); } },
    prompts, config: loadEngineConfig({}), log: pino({ level: 'silent' }),
  };
  const m = new Meeting({ snapshot, autoAnswer: true, deps });
  them = m.attachLane('them', () => {}, () => {});
  return m;
}
function say(text: string): void {
  them.audio(Buffer.alloc(32000));
  const s = speech.streams('them').at(-1)!;
  s.emit({ kind: 'piece', text, confidence: 0.9, startSec: 0, endSec: 0.5 });
  s.emit({ kind: 'pause' });
  s.emit({ kind: 'utterance_end' });
}
function read(r: AnswerReader): Promise<string[]> { return (async () => { const o: string[] = []; for await (const s of r) o.push(s); return o; })(); }
const joined = (a: string[]): string => a.join('');
const events = <T extends MeetingEventInput['type']>(type: T) =>
  sink.filter((e): e is Extract<MeetingEventInput, { type: T }> => e.type === type);

beforeEach(async () => {
  vi.useFakeTimers();
  fake = new FakeText(); speech = new FakeSpeech(); sink = []; core = new MemoryCore();
  meeting = await make();
});
afterEach(() => { meeting.close(); vi.useRealTimers(); });

describe('запрос с картинками', () => {
  it('картинки уходят модели для скриншотов с инструкцией screenshot', async () => {
    const r = read(meeting.ask('Реши задачу', [jpeg(1), jpeg(2)])); await vi.advanceTimersByTimeAsync(3000);
    expect(joined(await r)).toBe('Ответ vision-model');
    const parts = fake.calls[0]!.req.messages[0]!.parts;
    expect(parts.map((p) => p.type)).toEqual(['text', 'image', 'image']); expect((parts[0] as any).text).toContain(prompts.screenshot);
  });
  it('сохранение файлов не задерживает первые слова', async () => {
    core.saveDelayMs = 2000; const got: string[] = []; const r = meeting.ask('', [jpeg(1)]); (async () => { for await (const d of r) got.push(d); })();
    await vi.advanceTimersByTimeAsync(400); expect(got.length).toBeGreaterThan(0);
  });
  it('событие запроса содержит ключи файлов и идёт раньше события ответа', async () => {
    read(meeting.ask('', [jpeg(1), jpeg(2)])); await vi.advanceTimersByTimeAsync(5000);
    expect(sink.map((e) => e.type)).toEqual(['request', 'answer']);
    expect(events('request')[0]!).toMatchObject({ kind: 'screenshot', fileKeys: [expect.any(String), expect.any(String)] });
  });
  it('ядро недоступно — ответ есть, ключей нет', async () => {
    core.failing = true; const r = read(meeting.ask('', [jpeg(1)])); await vi.advanceTimersByTimeAsync(5000);
    expect(joined(await r)).toBe('Ответ vision-model'); expect(events('request')[0]!.fileKeys).toEqual([]);
  });
  it('сохранение дольше 3 с — событие уходит с тем, что успело', async () => {
    core.saveDelayMs = 10_000; read(meeting.ask('', [jpeg(1)])); await vi.advanceTimersByTimeAsync(3100);
    expect(events('request')[0]!.fileKeys).toEqual([]);
  });
  it('скриншот вытесняет идущий автоответ; два ответа не применяются', async () => {
    meeting.close(); meeting = await make({ dualAnswer: true });
    say('Что такое индекс?'); const r1 = read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(50);
    read(meeting.ask('', [jpeg(1)])); await vi.advanceTimersByTimeAsync(5000); await r1;
    expect(events('answer').map((e) => e.outcome)).toEqual(['superseded', 'done']);
    expect(fake.calls.filter((c) => c.model === 'vision-model')).toHaveLength(1);
  });

  it('ответ готов раньше сохранения — answer ждёт request, клиент не ждёт', async () => {
    core.saveDelayMs = 2000; const r = read(meeting.ask('', [jpeg(1)]));
    await vi.advanceTimersByTimeAsync(500);
    expect(joined(await r)).toBe('Ответ vision-model'); expect(sink).toEqual([]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(sink.map((e) => e.type)).toEqual(['request', 'answer']); expect(events('request')[0]!.fileKeys).toHaveLength(1);
  });
  it('закрытие встречи пишет request с тем, что успело, затем answer', async () => {
    core.saveDelayMs = 10_000; read(meeting.ask('', [jpeg(1)])); await vi.advanceTimersByTimeAsync(300);
    meeting.close();
    expect(sink.map((e) => e.type)).toEqual(['request', 'answer']); expect(events('request')[0]!.fileKeys).toEqual([]);
    expect(events('answer')[0]!.outcome).toBe('cancelled');
    await vi.advanceTimersByTimeAsync(20_000); expect(sink).toHaveLength(2);
  });
  it('пустой текст скриншота — вопросом пары служит [скриншот]', async () => {
    const r = read(meeting.ask('', [jpeg(1)])); await vi.advanceTimersByTimeAsync(3000); await r;
    read(meeting.ask('Ещё', [])); await vi.advanceTimersByTimeAsync(3000);
    expect((fake.calls[1]!.req.messages[0]!.parts[0] as any).text).toContain('В: [скриншот]');
  });
  it('отказы до хода: число, размер, пустая картинка — без событий', async () => {
    const bad = (images: ImageIn[], text: string) => {
      try { meeting.ask('', images); } catch (e) { expect(e).toBeInstanceOf(EngineError); expect((e as EngineError).code).toBe('bad_request'); expect((e as Error).message).toBe(text); return; }
      throw new Error('accepted');
    };
    bad(Array.from({ length: 6 }, () => jpeg(1)), 'Слишком много изображений');
    bad([{ mime: 'image/png', data: Buffer.alloc(10_485_761) }], 'Изображение слишком большое');
    bad([{ mime: 'image/png', data: Buffer.alloc(0) }], 'Пустое изображение');
    await vi.advanceTimersByTimeAsync(5000); expect(sink).toEqual([]); expect(fake.calls).toHaveLength(0);
  });
});
