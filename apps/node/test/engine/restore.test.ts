import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import type { CoreApi, MeetingEvent, MeetingEventInput } from '@ia/shared';
import { loadEngineConfig, type EngineConfig } from '../../src/config.js';
import { MemoryCore } from '../../src/core/memory-core.js';
import { EMPTY_PROMPTS } from '../../src/engine/deps.js';
import { MeetingEngine, type AnswerReader, type LaneHandle, type UtteranceOut } from '../../src/engine/engine.js';
import { FakeSpeech } from '../../src/providers/speech-fake.js';
import { FakeText } from '../../src/providers/text-fake.js';
import type { Lane } from '@ia/shared';

interface Node { engine: MeetingEngine; speech: FakeSpeech; fake: FakeText; out: UtteranceOut[]; handles: Map<string, LaneHandle>; pending: Promise<unknown>[] }

let core: MemoryCore;
let a: Node;
let b: Node;
let userId: string;

/** A node on the shared core; its events reach the core as the real queue would send them. */
function makeNode(over: Partial<EngineConfig> = {}): Node {
  const speech = new FakeSpeech(); const fake = new FakeText(); const pending: Promise<unknown>[] = [];
  const engine = new MeetingEngine({
    core: core as CoreApi, speech, text: () => fake, prompts: EMPTY_PROMPTS, log: pino({ level: 'silent' }),
    config: { ...loadEngineConfig({}), ...over },
    sink: { push: (e: MeetingEventInput) => { pending.push(core.pushEvents([{ ...e, id: randomUUID(), at: Date.now() } as MeetingEvent])); } },
  });
  return { engine, speech, fake, out: [], handles: new Map(), pending };
}
const flush = async (n: Node): Promise<void> => { await Promise.all(n.pending.splice(0)); };
const coreEvents = (): MeetingEvent[] => core.events;
const lastRequest = (evs: MeetingEvent[]) => evs.filter((e) => e.type === 'request').at(-1) as Extract<MeetingEvent, { type: 'request' }>;
const services = (kind: string) => coreEvents().filter((e) => e.type === 'service' && e.kind === kind) as Extract<MeetingEvent, { type: 'service' }>[];

async function read(r: AnswerReader): Promise<string[]> { const o: string[] = []; for await (const s of r) o.push(s); return o; }
const joined = (x: string[]): string => x.join('');

async function sayOn(n: Node, meetingId: string, lane: Lane, text: string): Promise<void> {
  const key = `${meetingId}/${lane}`;
  if (!n.handles.has(key)) {
    n.handles.set(key, await n.engine.attachLane({ meetingId, userId, lane, onUtterance: (u) => n.out.push(u), onEnd() {} }));
  }
  n.handles.get(key)!.audio(Buffer.alloc(32000));
  const s = n.speech.streams(lane).at(-1)!;
  s.emit({ kind: 'piece', text, confidence: 0.9, startSec: 0, endSec: 0.5 });
  s.emit({ kind: 'pause' });
  s.emit({ kind: 'utterance_end' });
}
async function answerOn(n: Node, meetingId: string): Promise<void> {
  const r = read(await n.engine.ask({ meetingId, userId, text: '', images: [] }));
  await vi.advanceTimersByTimeAsync(3000); await r;
}
const textOf = (req: unknown): string => JSON.stringify((req as { messages: unknown }).messages);

beforeEach(async () => {
  vi.useFakeTimers();
  core = new MemoryCore();
  await core.allow('u@x.test'); await core.startLogin('u@x.test');
  userId = (await core.confirmLogin('u@x.test', core.lastCode('u@x.test')!)).user.id;
  a = makeNode(); b = makeNode();
});
afterEach(async () => { await a.engine.shutdown(); await b.engine.shutdown(); vi.useRealTimers(); });

describe('восстановление встречи после перезапуска узла', () => {
  it('новый узел поднимает встречу из ядра и отвечает на прежний вопрос', async () => {
    const m = await a.engine.openMeeting({ userId, title: 't', autoAnswer: false });
    await sayOn(a, m.meetingId, 'them', 'Что такое индекс?'); await flush(a);
    const got: UtteranceOut[] = [];
    await b.engine.attachLane({ meetingId: m.meetingId, userId, lane: 'them', onUtterance: (u) => got.push(u), onEnd() {} });
    const r = read(await b.engine.ask({ meetingId: m.meetingId, userId, text: '', images: [] })); await vi.advanceTimersByTimeAsync(3000);
    expect(joined(await r)).toBe('Ответ smart-model'); await flush(b);
    expect(lastRequest(coreEvents()).text).toBe('Что такое индекс?');
    expect(b.engine.activeMeetings().map((x) => x.meetingId)).toEqual([m.meetingId]);
  });

  it('восстановлены предыдущие вопросы и состояние автоответа', async () => {
    const m = await a.engine.openMeeting({ userId, title: 't', autoAnswer: true });
    await sayOn(a, m.meetingId, 'them', 'Первый вопрос?'); await answerOn(a, m.meetingId);
    await vi.advanceTimersByTimeAsync(10);
    await a.engine.setAutoAnswer({ meetingId: m.meetingId, userId, on: false }); await flush(a);
    await sayOn(b, m.meetingId, 'them', 'Второй вопрос?');
    expect(b.out.at(-1)).toMatchObject({ autoTriggered: false });
    read(await b.engine.ask({ meetingId: m.meetingId, userId, text: '', images: [] })); await vi.advanceTimersByTimeAsync(3000);
    expect(textOf(b.fake.calls.at(-1)!.req)).toContain('В: Первый вопрос?');
  });

  it('автоответ, включённый до перезапуска, остаётся включённым; события auto_answer пишутся при каждом вызове', async () => {
    const m = await a.engine.openMeeting({ userId, title: 't', autoAnswer: true });
    await a.engine.setAutoAnswer({ meetingId: m.meetingId, userId, on: false });
    await a.engine.setAutoAnswer({ meetingId: m.meetingId, userId, on: true }); await flush(a);
    expect(services('meeting_open')[0]!.data).toEqual({ autoAnswer: true });
    expect(services('auto_answer').map((e) => e.data)).toEqual([{ on: false }, { on: true }]);
    await sayOn(b, m.meetingId, 'them', 'Второй вопрос?');
    expect(b.out.at(-1)).toMatchObject({ autoTriggered: true });
  });

  it('без событий автоответа в ядре он включён', async () => {
    const snap = await core.openMeeting({ userId, title: 't' });
    await sayOn(b, snap.meetingId, 'them', 'Второй вопрос?');
    expect(b.out.at(-1)).toMatchObject({ autoTriggered: true });
  });

  it('при восстановлении пишется lane_reconnect, а meeting_open не повторяется', async () => {
    const m = await a.engine.openMeeting({ userId, title: 't', autoAnswer: true }); await flush(a);
    await b.engine.setAutoAnswer({ meetingId: m.meetingId, userId, on: false }); await flush(b);
    expect(services('meeting_open')).toHaveLength(1);
    expect(services('lane_reconnect').map((e) => e.data)).toEqual([{ reason: 'node_restart' }]);
  });

  it('openMeeting с resumeId идёт тем же путём; autoAnswer вызова игнорируется', async () => {
    const m = await a.engine.openMeeting({ userId, title: 't', autoAnswer: true }); await flush(a);
    const r = await b.engine.openMeeting({ userId, title: 'x', autoAnswer: false, resumeId: m.meetingId });
    expect(r.meetingId).toBe(m.meetingId);
    await sayOn(b, m.meetingId, 'them', 'Второй вопрос?');
    expect(b.out.at(-1)).toMatchObject({ autoTriggered: true });
    await expect(b.engine.openMeeting({ userId, title: 'x', autoAnswer: true, resumeId: randomUUID() })).rejects.toMatchObject({ code: 'session_not_active' });
  });

  it('две дорожки одновременно — одно обращение к ядру', async () => {
    const m = await a.engine.openMeeting({ userId, title: 't', autoAnswer: true }); await flush(a);
    const spy = vi.spyOn(core, 'resumeMeeting');
    await Promise.all((['me', 'them'] as Lane[]).map((lane) => b.engine.attachLane({ meetingId: m.meetingId, userId, lane, onUtterance() {}, onEnd() {} })));
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('закрытая встреча и чужой пользователь — session_not_active; ядро недоступно — unavailable', async () => {
    const m = await a.engine.openMeeting({ userId, title: 't', autoAnswer: true }); await flush(a);
    await expect(b.engine.ask({ meetingId: m.meetingId, userId: 'u2', text: 'x', images: [] })).rejects.toMatchObject({ code: 'session_not_active' });
    expect(b.engine.activeMeetings()).toEqual([]);
    core.failing = true;
    await expect(b.engine.ask({ meetingId: m.meetingId, userId, text: 'x', images: [] })).rejects.toMatchObject({ code: 'unavailable' });
    core.failing = false; await a.engine.closeActiveMeeting(userId);
    await expect(b.engine.ask({ meetingId: m.meetingId, userId, text: 'x', images: [] })).rejects.toMatchObject({ code: 'session_not_active' });
  });

  it('отказ ядра не оставляет записи: следующая попытка снова идёт в ядро', async () => {
    const m = await a.engine.openMeeting({ userId, title: 't', autoAnswer: true }); await flush(a);
    core.failing = true;
    await expect(b.engine.setAutoAnswer({ meetingId: m.meetingId, userId, on: false })).rejects.toMatchObject({ code: 'unavailable' });
    core.failing = false;
    await b.engine.setAutoAnswer({ meetingId: m.meetingId, userId, on: false });
    expect(b.engine.activeMeetings()).toHaveLength(1);
  });

  it('предел maxMeetings действует и на восстановление; встреча в ядре остаётся открытой', async () => {
    const m = await a.engine.openMeeting({ userId, title: 't', autoAnswer: true }); await flush(a);
    const c = makeNode({ maxMeetings: 0 });
    await expect(c.engine.setAutoAnswer({ meetingId: m.meetingId, userId, on: false })).rejects.toMatchObject({ code: 'limit' });
    expect(c.engine.activeMeetings()).toEqual([]);
    await expect(core.resumeMeeting(m.meetingId)).resolves.toBeDefined();
    await c.engine.shutdown();
  });

  it('остановленный узел не обращается к ядру', async () => {
    const m = await a.engine.openMeeting({ userId, title: 't', autoAnswer: true }); await flush(a);
    await b.engine.shutdown();
    const spy = vi.spyOn(core, 'resumeMeeting');
    await expect(b.engine.ask({ meetingId: m.meetingId, userId, text: 'x', images: [] })).rejects.toMatchObject({ code: 'restarting' });
    expect(spy).not.toHaveBeenCalled();
  });

  it('восстановленная встреча закрывается по отсутствию потоков', async () => {
    const m = await a.engine.openMeeting({ userId, title: 't', autoAnswer: true }); await flush(a);
    await b.engine.setAutoAnswer({ meetingId: m.meetingId, userId, on: true });
    await vi.advanceTimersByTimeAsync(loadEngineConfig({}).noStreamCloseMs + 10);
    expect(b.engine.activeMeetings()).toEqual([]);
  });
});
