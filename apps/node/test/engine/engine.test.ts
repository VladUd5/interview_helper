import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEngineConfig } from '../../src/config.js';
import { MemoryCore } from '../../src/core/memory-core.js';
import { MeetingEngine, type AnswerReader } from '../../src/engine/engine.js';
import { Meeting } from '../../src/engine/meeting.js';
import { memorySink, testDeps } from '../helpers/deps.js';

describe('MeetingEngine limits, auto-close and service events', () => {
  let core: MemoryCore;
  let engine: MeetingEngine;
  let sink: ReturnType<typeof memorySink>;
  const service = () => sink.events.filter((e) => e.type === 'service');
  beforeEach(() => {
    vi.useFakeTimers();
    core = new MemoryCore(); sink = memorySink();
    engine = new MeetingEngine(testDeps({ core, sink, config: loadEngineConfig({}) }));
  });
  afterEach(async () => { await engine.shutdown(); vi.restoreAllMocks(); vi.useRealTimers(); });

  it('41-я встреча отклоняется', async () => {
    for (let i = 0; i < 40; i++) await engine.openMeeting({ userId: 'u' + i, title: 't', autoAnswer: true });
    await expect(engine.openMeeting({ userId: 'u40', title: 't', autoAnswer: true })).rejects.toMatchObject({ code: 'limit' });
  });
  it('события открытия, жизни и закрытия', async () => {
    const { meetingId } = await engine.openMeeting({ userId: 'u1', title: 't', autoAnswer: true });
    await engine.attachLane({ meetingId, userId: 'u1', lane: 'me', onUtterance() {}, onEnd() {} });
    await vi.advanceTimersByTimeAsync(60_000); await engine.closeActiveMeeting('u1');
    expect(service().map((e) => e.kind)).toEqual(['meeting_open', 'alive', 'meeting_close']);
    expect(service().at(-1)).toMatchObject({ meetingId, data: { reason: 'user' } });
    expect(core.closed).toEqual([[meetingId, 'user']]);
  });
  it('10 минут без потоков — закрытие узлом; поток откладывает закрытие', async () => {
    const a = await engine.openMeeting({ userId: 'u1', title: 't', autoAnswer: true });
    const h = await engine.attachLane({ meetingId: a.meetingId, userId: 'u1', lane: 'me', onUtterance() {}, onEnd() {} });
    await vi.advanceTimersByTimeAsync(20 * 60_000); expect(engine.activeMeetings()).toHaveLength(1);
    h.close(); await vi.advanceTimersByTimeAsync(10 * 60_000 + 1000);
    expect(engine.activeMeetings()).toHaveLength(0); expect(core.closed).toEqual([[a.meetingId, 'node']]);
  });
  it('встреча дольше 4 часов закрывается, поток получает session_not_active', async () => {
    const a = await engine.openMeeting({ userId: 'u1', title: 't', autoAnswer: true }); const ends: any[] = [];
    await engine.attachLane({ meetingId: a.meetingId, userId: 'u1', lane: 'me', onUtterance() {}, onEnd: (e) => ends.push(e) });
    await vi.advanceTimersByTimeAsync(4 * 3600_000 + 60_000);
    expect(ends[0]).toMatchObject({ code: 'session_not_active' });
    expect(core.closed).toEqual([[a.meetingId, 'node']]);
  });
  it('остановка узла не закрывает встречи в ядре, потоки получают restarting', async () => {
    const a = await engine.openMeeting({ userId: 'u1', title: 't', autoAnswer: true }); const ends: any[] = [];
    await engine.attachLane({ meetingId: a.meetingId, userId: 'u1', lane: 'me', onUtterance() {}, onEnd: (e) => ends.push(e) });
    await engine.shutdown();
    expect(ends[0]).toMatchObject({ code: 'restarting' }); expect(core.closed).toEqual([]);
    expect(service().map((e) => e.kind)).not.toContain('meeting_close');
  });
  it('после закрытия и остановки таймеры сняты', async () => {
    await engine.openMeeting({ userId: 'u1', title: 't', autoAnswer: true });
    await engine.openMeeting({ userId: 'u2', title: 't', autoAnswer: true });
    await engine.closeActiveMeeting('u1'); await engine.shutdown();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('недоступное ядро не мешает закрыть встречу', async () => {
    await engine.openMeeting({ userId: 'u1', title: 't', autoAnswer: true }); core.failing = true;
    await engine.closeActiveMeeting('u1'); expect(engine.activeMeetings()).toHaveLength(0);
  });
  it('исключённый из списка получает access_denied', async () => {
    core.deny('u9');
    await expect(engine.openMeeting({ userId: 'u9', title: 't', autoAnswer: true })).rejects.toMatchObject({ code: 'access_denied' });
  });
  it('закончившиеся читатели ответа не копятся: остановка не закрывает их повторно', async () => {
    const closes = vi.fn();
    const readers: AnswerReader[] = [];
    vi.spyOn(Meeting.prototype, 'ask').mockImplementation(() => {
      const r: AnswerReader = { async *[Symbol.asyncIterator]() { yield 'x'; }, close: closes };
      readers.push(r);
      return r;
    });
    const { meetingId } = await engine.openMeeting({ userId: 'u1', title: 't', autoAnswer: true });
    const finished = await engine.ask({ meetingId, userId: 'u1', text: 'a', images: [] });
    for await (const part of finished) void part;
    const closed = await engine.ask({ meetingId, userId: 'u1', text: 'b', images: [] });
    closed.close();
    const open = await engine.ask({ meetingId, userId: 'u1', text: 'c', images: [] });
    expect(closes).toHaveBeenCalledTimes(1); // only the explicit close() of the second reader, passed through
    await engine.shutdown();
    expect(closes).toHaveBeenCalledTimes(2); // the shutdown closed just the reader that was still open
    void open;
  });
  it('после начала остановки открытие, подключение дорожки, запрос и автоответ отклоняются как restarting', async () => {
    const { meetingId } = await engine.openMeeting({ userId: 'u1', title: 't', autoAnswer: true });
    await engine.shutdown();
    const restarting = { code: 'restarting', message: 'Server is restarting' };
    await expect(engine.openMeeting({ userId: 'u2', title: 't', autoAnswer: true })).rejects.toMatchObject(restarting);
    await expect(engine.attachLane({ meetingId, userId: 'u1', lane: 'me', onUtterance() {}, onEnd() {} })).rejects.toMatchObject(restarting);
    await expect(engine.ask({ meetingId, userId: 'u1', text: 'a', images: [] })).rejects.toMatchObject(restarting);
    await expect(engine.setAutoAnswer({ meetingId, userId: 'u1', on: false })).rejects.toMatchObject(restarting);
  });
});
