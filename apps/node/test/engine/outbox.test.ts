import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreError, type MeetingEvent, type MeetingEventInput } from '@ia/shared';
import { MemoryCore } from '../../src/core/memory-core.js';
import { Outbox } from '../../src/engine/outbox.js';

let core: MemoryCore;
let box: Outbox;
let meetingId: string;
const log = pino({ level: 'silent' });
const cfg = { outboxFlushMs: 1000, outboxBatch: 50, outboxMax: 10_000 };

const ev = (text: string): MeetingEventInput => ({
  type: 'utterance', meetingId, lane: 'them', text, confidence: 1, startSec: 0, endSec: 1, verdict: null,
});
const service = (kind: 'alive' = 'alive'): MeetingEventInput => ({ type: 'service', meetingId, kind, data: {} });
const queuedOf = (b: Outbox): MeetingEvent[] => (b as unknown as { queue: MeetingEvent[] }).queue;
const queued = () => queuedOf(box);

beforeEach(async () => {
  vi.useFakeTimers();
  core = new MemoryCore();
  meetingId = (await core.openMeeting({ userId: 'u1', title: 't' })).meetingId;
  box = new Outbox({ core, config: cfg, log });
});
afterEach(() => { vi.useRealTimers(); });

describe('Outbox', () => {
  it('пачка уходит через секунду', async () => {
    box.push(ev('a')); await vi.advanceTimersByTimeAsync(999); expect(core.events).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1); expect(core.events).toHaveLength(1);
  });
  it('50 событий уходят сразу, пачками не больше 50', async () => {
    for (let i = 0; i < 120; i++) box.push(ev('e' + i)); await vi.advanceTimersByTimeAsync(1100);
    expect(core.batches.map((b) => b.length)).toEqual([50, 50, 20]);
  });
  it('время событий строго растёт', () => {
    vi.setSystemTime(5000); box.push(ev('a')); box.push(ev('b')); box.push(ev('c'));
    expect(queued().map((e) => e.at)).toEqual([5000, 5001, 5002]);
  });
  it('ядро недоступно — события ждут и уходят после восстановления, без дублей', async () => {
    core.failing = true; box.push(ev('a')); await vi.advanceTimersByTimeAsync(10_000); expect(box.size()).toBe(1);
    core.failing = false; await vi.advanceTimersByTimeAsync(30_000);
    expect(core.events).toHaveLength(1); expect(box.size()).toBe(0);
  });
  it('повторы через 1, 2, 4, 8, 16, 30, 30 с', async () => {
    core.failing = true;
    const calls: number[] = [];
    const orig = core.pushEvents.bind(core);
    core.pushEvents = async (e) => { calls.push(Date.now()); return orig(e); };
    vi.setSystemTime(0); box.push(ev('a'));
    await vi.advanceTimersByTimeAsync(1000 + 1000 + 2000 + 4000 + 8000 + 16_000 + 30_000 + 30_000);
    expect(calls.map((t) => t / 1000)).toEqual([1, 2, 4, 8, 16, 32, 62, 92]);
  });
  it('переполнение: сначала отбрасываются старые служебные', async () => {
    core.failing = true; const b = new Outbox({ core, config: { outboxFlushMs: 1000, outboxBatch: 50, outboxMax: 3 }, log });
    b.push(service('alive')); b.push(ev('u1')); b.push(ev('u2')); b.push(ev('u3'));
    expect(queuedOf(b).map((e) => e.type)).toEqual(['utterance', 'utterance', 'utterance']);
    b.push(ev('u4')); expect(queuedOf(b).map((e: any) => e.text)).toEqual(['u2', 'u3', 'u4']);
  });
  it('число отброшенных при переполнении пишется в журнал', () => {
    const warn = vi.fn();
    const b = new Outbox({ core, config: { ...cfg, outboxMax: 1 }, log: { warn, error: warn } as any });
    b.push(ev('a')); b.push(ev('b'));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).toContain('1');
  });
  it('stop досылает очередь', async () => {
    box.push(ev('a')); const p = box.stop(); await vi.advanceTimersByTimeAsync(10); await p;
    expect(core.events).toHaveLength(1);
  });
  it('stop не ждёт дольше 5 с, если ядро зависло', async () => {
    core.pushEvents = () => new Promise<void>(() => {}); box.push(ev('a'));
    let done = false; const p = box.stop().then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(4999); expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1); await p; expect(done).toBe(true);
  });
  it('push во время долгой неудачной отправки не создаёт второй таймер: повтор ровно по лесенке', async () => {
    const calls: number[] = [];
    core.pushEvents = async () => {
      calls.push(Date.now());
      await new Promise((r) => setTimeout(r, 500));
      throw new Error('down');
    };
    vi.setSystemTime(0); box.push(ev('a'));
    await vi.advanceTimersByTimeAsync(1200); box.push(ev('b'));
    await vi.advanceTimersByTimeAsync(400); // t=1600, send failed at 1500
    expect(calls).toEqual([1000]);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(899); // t=2499, backoff ends at 2500
    expect(calls).toEqual([1000]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual([1000, 2500]);
    core.pushEvents = () => new Promise<void>(() => {});
    await vi.advanceTimersByTimeAsync(5000);
    const p = box.stop(); await vi.advanceTimersByTimeAsync(5000); await p;
    expect(vi.getTimerCount()).toBe(0);
  });
  it('stop повторяет по лесенке: ядро восстановилось — событие доставлено', async () => {
    core.failing = true; box.push(ev('a'));
    const p = box.stop(); await vi.advanceTimersByTimeAsync(10);
    core.failing = false; await vi.advanceTimersByTimeAsync(1000); await p;
    expect(core.events).toHaveLength(1); expect(box.size()).toBe(0);
  });
  it('stop при недоступном ядре: повторы 1, 2 с, не позже 5 с, в журнале число недоставленных', async () => {
    const warn = vi.fn();
    const b = new Outbox({ core, config: cfg, log: { warn, error: warn } as any });
    core.failing = true;
    const calls: number[] = []; const orig = core.pushEvents.bind(core);
    core.pushEvents = async (e) => { calls.push(Date.now()); return orig(e); };
    vi.setSystemTime(0); b.push(ev('секретный текст'));
    let doneAt = -1; const p = b.stop().then(() => { doneAt = Date.now(); });
    await vi.advanceTimersByTimeAsync(5000); await p;
    expect(calls).toEqual([0, 1000, 3000]);
    expect(doneAt).toBeLessThanOrEqual(5000); expect(b.size()).toBe(1);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain('"unsent":1'); expect(logged).not.toContain('секретный');
    expect(logged).not.toContain('will retry');
    expect(vi.getTimerCount()).toBe(0);
  });
  it('stop начинает лесенку с 1 с, даже если до него было много неудач', async () => {
    core.failing = true; box.push(ev('a'));
    await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000 + 8000 + 100); // four failed attempts, the next pause is 16 s
    expect(box.size()).toBe(1);
    const recoverAt = Date.now() + 1500;
    const orig = core.pushEvents.bind(core);
    core.pushEvents = async (e) => { core.failing = Date.now() < recoverAt; return orig(e); };
    const p = box.stop(); await vi.advanceTimersByTimeAsync(5000); await p;
    expect(core.events).toHaveLength(1); expect(box.size()).toBe(0);
  });
  it('invalid: пачка отбрасывается без повторов, число событий в журнале без текста', async () => {
    const warn = vi.fn();
    const b = new Outbox({ core, config: cfg, log: { warn, error: warn } as any });
    let calls = 0;
    core.pushEvents = async () => { calls += 1; throw new CoreError('invalid'); };
    b.push(ev('секретный текст')); b.push(ev('другой'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toBe(1); expect(b.size()).toBe(0);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain('2'); expect(logged).not.toContain('секретный');
  });
});
