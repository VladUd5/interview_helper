import { EventEmitter } from 'node:events';
import * as grpc from '@grpc/grpc-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreError } from '@ia/shared';
import { createVerifier, type Verifier } from '../../src/compat/auth.js';
import { MemoryCore } from '../../src/core/memory-core.js';
import { EngineError, MeetingEngine, type AnswerReader } from '../../src/engine/engine.js';
import { Turn } from '../../src/engine/turn.js';
import { nativeMeetingHandlers } from '../../src/native/meeting.js';
import { FakeText } from '../../src/providers/text-fake.js';
import { memorySink, testDeps } from '../helpers/deps.js';

class Call extends EventEmitter {
  metadata = new grpc.Metadata();
  cancelled = false;
  writableEnded = false;
  chunks: { textDelta: string }[] = [];
  failure: grpc.ServiceError | undefined;
  blocked = false;
  write = vi.fn((part: { textDelta: string }) => { this.chunks.push(part); return !this.blocked; });
  end = vi.fn(() => { this.writableEnded = true; });
  constructor(readonly request: object, token = '') {
    super();
    if (token) this.metadata.set('authorization', `Bearer ${token}`);
    this.on('error', (e) => { this.failure = e; });
  }
  cancel() { this.cancelled = true; this.emit('cancelled'); }
}
const deferred = <T>() => { let resolve!: (v: T) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { promise, resolve }; };

describe('native text meetings', () => {
  let core: MemoryCore;
  let engine: MeetingEngine;
  let verifier: Verifier;
  let handlers: ReturnType<typeof nativeMeetingHandlers>;
  let token: string;
  let otherToken: string;
  let userId: string;
  let sink: ReturnType<typeof memorySink>;
  let text: FakeText;
  beforeEach(async () => {
    core = new MemoryCore(); core.allow('one@test.local'); core.allow('two@test.local');
    token = await core.issueToken('one@test.local'); otherToken = await core.issueToken('two@test.local');
    userId = core.userByEmail('one@test.local').id;
    verifier = createVerifier(core); sink = memorySink(); text = new FakeText();
    text.behaviors['*'] = { firstTokenMs: 1, tokenMs: 1, text: 'один два три' };
    engine = new MeetingEngine(testDeps({ core, sink, text: () => text }));
    handlers = nativeMeetingHandlers(engine, verifier);
  });
  afterEach(async () => { await engine.shutdown(); await verifier.stop(); vi.restoreAllMocks(); });
  const unary = (method: string, request: object, auth?: string): Promise<any> => new Promise((resolve, reject) => {
    handlers[method]!(new Call(request, auth) as any, ((err: unknown, value: object) => err ? reject(err) : resolve(value)) as any);
  });
  const open = () => unary('openMeeting', { title: ' встреча ', userId: 'forged' }, token);
  const ask = (request: object, auth = token) => { const call = new Call(request, auth); (handlers.askText as grpc.handleServerStreamingCall<any, any>)(call as any); return call; };

  it('requires metadata authentication, never body identity/token', async () => {
    await expect(unary('openMeeting', { title: 'x', token, userId })).rejects.toMatchObject({ code: grpc.status.UNAUTHENTICATED });
    const invalid = ask({ meetingId: 'x', text: 'x' }, 'invalid');
    await vi.waitFor(() => expect(invalid.failure?.code).toBe(grpc.status.UNAUTHENTICATED));
    expect(engine.activeMeetings()).toEqual([]);
  });
  it('opens disabled auto-answer, trims title and returns milliseconds', async () => {
    const spy = vi.spyOn(engine, 'openMeeting'); const result = await open();
    expect(result).toEqual({ meetingId: expect.any(String), startedAtUnixMs: expect.any(Number) });
    expect(spy).toHaveBeenCalledWith({ userId, title: 'встреча', autoAnswer: false });
    expect(sink.events).toContainEqual(expect.objectContaining({ kind: 'meeting_open', data: { autoAnswer: false } }));
  });
  it.each(['', '   ', 'я'.repeat(201), undefined])('rejects invalid title %s', async (title) => {
    await expect(unary('openMeeting', { title }, token)).rejects.toMatchObject({ code: grpc.status.INVALID_ARGUMENT });
  });
  it('counts Unicode codepoints, not UTF-16 units', async () => {
    await expect(unary('openMeeting', { title: '😀'.repeat(200) }, token)).resolves.toHaveProperty('meetingId');
  });
  it('validates identifiers and text before asking', async () => {
    const spy = vi.spyOn(engine, 'ask');
    for (const request of [{ meetingId: '', text: 'q' }, { meetingId: ' a ', text: 'q' }, { meetingId: 'a', text: ' ' }, { meetingId: 'a', text: 'x'.repeat(4001) }]) {
      const c = ask(request); await vi.waitFor(() => expect(c.failure?.code).toBe(grpc.status.INVALID_ARGUMENT));
    }
    expect(spy).not.toHaveBeenCalled();
  });
  it('streams first fake delta before completion, preserving order', async () => {
    text.behaviors['*']!.tokenMs = 100;
    const { meetingId } = await open(); const c = ask({ meetingId, text: ' вопрос ', userId: 'forged' });
    await vi.waitFor(() => expect(c.chunks.length).toBeGreaterThan(0)); expect(c.writableEnded).toBe(false);
    await vi.waitFor(() => expect(c.writableEnded).toBe(true));
    expect(c.chunks.map((p) => p.textDelta).join('')).toBe('один два три'); expect(c.failure).toBeUndefined();
  });
  it('hides foreign, unknown and inactive meetings behind NOT_FOUND', async () => {
    const { meetingId } = await open();
    const c = ask({ meetingId, text: 'q' }, otherToken);
    await vi.waitFor(() => expect(c.failure?.code).toBe(grpc.status.NOT_FOUND));
    await expect(unary('closeMeeting', { meetingId }, otherToken)).rejects.toMatchObject({ code: grpc.status.NOT_FOUND });
    await expect(unary('closeMeeting', { meetingId: 'unknown' }, token)).rejects.toMatchObject({ code: grpc.status.NOT_FOUND });
    await unary('closeMeeting', { meetingId }, token);
    await expect(unary('closeMeeting', { meetingId }, token)).rejects.toMatchObject({ code: grpc.status.NOT_FOUND });
    expect(core.closed).toContainEqual([meetingId, 'user']);
    expect(sink.events).toContainEqual(expect.objectContaining({ meetingId, kind: 'meeting_close' }));
  });
  it('stale ID never closes a newer meeting, including an in-flight close', async () => {
    const first = await open(); const gate = deferred<void>(); const real = core.closeMeeting.bind(core);
    vi.spyOn(core, 'closeMeeting').mockImplementation(async (...args) => { await gate.promise; await real(...args); });
    const closing = unary('closeMeeting', first, token);
    await vi.waitFor(() => expect(engine.activeMeetings()).toEqual([]));
    const second = await open(); gate.resolve(); await closing;
    await expect(unary('closeMeeting', first, token)).rejects.toMatchObject({ code: grpc.status.NOT_FOUND });
    expect(engine.activeMeetings().map((m) => m.meetingId)).toEqual([second.meetingId]);
  });
  it('does not restore an out-of-memory meeting to close it', async () => {
    const { meetingId } = await core.openMeeting({ userId, title: 'remote' }); const resume = vi.spyOn(core, 'resumeMeeting');
    await expect(unary('closeMeeting', { meetingId }, token)).rejects.toMatchObject({ code: grpc.status.NOT_FOUND });
    expect(resume).not.toHaveBeenCalled();
  });
  it('AskText does not restore a stale meeting or displace the current one', async () => {
    const stale = await core.openMeeting({ userId, title: 'stale' });
    const active = await open(); const resume = vi.spyOn(core, 'resumeMeeting');
    const c = ask({ meetingId: stale.meetingId, text: 'q' });
    await vi.waitFor(() => expect(c.failure?.code).toBe(grpc.status.NOT_FOUND));
    expect(resume).not.toHaveBeenCalled();
    expect(engine.activeMeetings().map((m) => m.meetingId)).toEqual([active.meetingId]);
  });
  it('shutdown unblocks a transport stalled on drain', async () => {
    const { meetingId } = await open(); const c = new Call({ meetingId, text: 'q' }, token);
    c.blocked = true; (handlers.askText as grpc.handleServerStreamingCall<any, any>)(c as any);
    await vi.waitFor(() => expect(c.chunks).toHaveLength(1));
    await engine.shutdown();
    await vi.waitFor(() => expect(c.failure?.code).toBe(grpc.status.UNAVAILABLE));
    expect(c.listenerCount('drain')).toBe(0);
  });
  it('cancels before authentication without acquiring a reader', async () => {
    const gate = deferred<void>(); const real = verifier.verify.bind(verifier);
    vi.spyOn(verifier, 'verify').mockImplementation(async (t) => { await gate.promise; return real(t); });
    const spy = vi.spyOn(engine, 'ask'); const c = ask({ meetingId: 'id', text: 'q' }); c.cancel(); gate.resolve();
    await vi.waitFor(() => expect(verifier.verify).toHaveResolved()); expect(spy).not.toHaveBeenCalled();
  });
  it('closes a reader acquired after cancellation', async () => {
    const gate = deferred<AnswerReader>(); const close = vi.fn(); vi.spyOn(engine, 'ask').mockReturnValue(gate.promise);
    const c = ask({ meetingId: 'id', text: 'q' }); await vi.waitFor(() => expect(engine.ask).toHaveBeenCalled()); c.cancel();
    gate.resolve({ close, async *[Symbol.asyncIterator]() { yield 'must not send'; } });
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce()); expect(c.chunks).toEqual([]);
  });
  it('waits for drain without losing deltas and removes listeners', async () => {
    const close = vi.fn(); const next = vi.fn();
    vi.spyOn(engine, 'ask').mockResolvedValue({ close, async *[Symbol.asyncIterator]() { for (const s of ['a', 'b', 'c']) { next(); yield s; } } });
    const c = new Call({ meetingId: 'id', text: 'q' }, token); c.blocked = true; (handlers.askText as grpc.handleServerStreamingCall<any, any>)(c as any);
    await vi.waitFor(() => expect(c.chunks).toHaveLength(1)); expect(next).toHaveBeenCalledOnce();
    c.blocked = false; c.emit('drain'); await vi.waitFor(() => expect(c.writableEnded).toBe(true));
    expect(c.chunks.map((p) => p.textDelta)).toEqual(['a', 'b', 'c']); expect(close).toHaveBeenCalled();
    expect(c.listenerCount('drain')).toBe(0); expect(c.listenerCount('cancelled')).toBe(0);
  });
  it('cancel while waiting for drain closes reader and clears listeners', async () => {
    const close = vi.fn(); vi.spyOn(engine, 'ask').mockResolvedValue({ close, async *[Symbol.asyncIterator]() { yield 'a'; yield 'b'; } });
    const c = new Call({ meetingId: 'id', text: 'q' }, token); c.blocked = true; (handlers.askText as grpc.handleServerStreamingCall<any, any>)(c as any);
    await vi.waitFor(() => expect(c.chunks).toHaveLength(1)); c.cancel();
    await vi.waitFor(() => expect(c.listenerCount('drain')).toBe(0)); expect(close).toHaveBeenCalled(); expect(c.chunks).toHaveLength(1);
  });
  it('superseding a native answer does not report successful EOF', async () => {
    const { meetingId } = await open(); text.behaviors['*']!.tokenMs = 1000;
    const first = ask({ meetingId, text: 'first' });
    await vi.waitFor(() => expect(first.chunks).toHaveLength(1));
    const second = ask({ meetingId, text: 'second' });
    await vi.waitFor(() => expect(first.failure?.code).toBe(grpc.status.UNAVAILABLE));
    expect(first.writableEnded).toBe(false); second.cancel();
  });
  it.each([true, false])('provider failure is non-OK without a compatibility tail (beforeFirst=%s)', async (beforeFirst) => {
    const { meetingId } = await open();
    text.behaviors['*'] = { firstTokenMs: 1, tokenMs: 1, text: 'first second', ...(beforeFirst ? { failBeforeFirst: true } : { failAfterChars: 6 }) };
    const c = ask({ meetingId, text: 'q' });
    await vi.waitFor(() => expect(c.failure?.code).toBe(grpc.status.UNAVAILABLE), { timeout: 5000 });
    expect(c.writableEnded).toBe(false);
    expect(c.chunks.map((p) => p.textDelta).join('')).toBe(beforeFirst ? '' : 'first ');
  });
  it('overflow fails immediately even while transport remains blocked', async () => {
    const { meetingId } = await open();
    text.behaviors['*'] = { firstTokenMs: 1, tokenMs: 0, text: 'a ' + 'б'.repeat(300_000) };
    const c = new Call({ meetingId, text: 'q' }, token); c.blocked = true; (handlers.askText as grpc.handleServerStreamingCall<any, any>)(c as any);
    await vi.waitFor(() => expect(c.failure?.code).toBe(grpc.status.RESOURCE_EXHAUSTED));
    expect(c.writableEnded).toBe(false); expect(c.listenerCount('drain')).toBe(0);
  });
  it.each([
    [new EngineError('limit', 'secret'), grpc.status.RESOURCE_EXHAUSTED],
    [new EngineError('restarting'), grpc.status.UNAVAILABLE],
    [new CoreError('unavailable'), grpc.status.UNAVAILABLE],
    [new CoreError('access_denied', 'secret'), grpc.status.PERMISSION_DENIED],
    [new CoreError('not_allowed', 'secret'), grpc.status.PERMISSION_DENIED],
    [new EngineError('access_denied'), grpc.status.PERMISSION_DENIED],
    [Object.assign(new Error('Unauthenticated'), { code: grpc.status.UNAUTHENTICATED, details: 'Unauthenticated', metadata: new grpc.Metadata() }), grpc.status.UNAUTHENTICATED],
    [new Error('secret'), grpc.status.INTERNAL],
  ])('safe mapping %s', async (error, code) => {
    vi.spyOn(engine, 'openMeeting').mockRejectedValue(error);
    await expect(open()).rejects.toMatchObject({ code });
    await open().catch((e: Error) => expect(e.message).not.toContain('secret'));
  });
});

describe('bounded Turn readers (native opt-in)', () => {
  it('overflow is explicit, clears buffered data and detaches', async () => {
    const abandoned = vi.fn(); const overflow = vi.fn();
    const turn = new Turn({ kind: 'text', question: 'q', state: 'streaming', config: { readerGraceMs: 60_000, announceTtlMs: 60_000 }, onAbandoned: abandoned });
    const r = turn.attach({ maxBufferedBytes: 3, onOverflow: overflow });
    turn.push('аб'); expect(overflow).toHaveBeenCalledOnce();
    await expect(r[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: 'limit' });
    turn.finish('cancelled');
  });
});
