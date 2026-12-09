import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:http';
import * as grpc from '@grpc/grpc-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreError, newId } from '@ia/shared';
import { createVerifier, type Verifier } from '../../src/compat/auth.js';
import { HttpCore } from '../../src/core/http-core.js';
import { MemoryCore } from '../../src/core/memory-core.js';
import { EngineError, MeetingEngine, type AnswerReader } from '../../src/engine/engine.js';
import { RUNTIME_DRAIN_MS, RUNTIME_LEASE_MS, RUNTIME_RENEW_MS, SessionJournal } from '../../src/engine/session.js';
import { Turn } from '../../src/engine/turn.js';
import { failure, nativeMeetingHandlers } from '../../src/native/meeting.js';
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

describe('gRPC error hardening and HttpCore 403 mapping', () => {
  it('passes through only trusted sanitized statuses and scrubs metadata', () => {
    const dirtyMeta = new grpc.Metadata();
    dirtyMeta.set('x-provider-secret', 'sk-secret-value');
    dirtyMeta.set('x-upstream-host', '10.0.0.5:8090');
    const trusted = Object.assign(new Error('Unauthenticated'), {
      code: grpc.status.UNAUTHENTICATED,
      details: 'Unauthenticated',
      metadata: dirtyMeta,
    });
    const mapped = failure(trusted);
    expect(mapped.code).toBe(grpc.status.UNAUTHENTICATED);
    expect(mapped.details).toBe('Unauthenticated');
    expect(mapped.message).toBe('Unauthenticated');
    expect(mapped.metadata.getMap()).toEqual({});
    expect(mapped).not.toBe(trusted);
  });

  it.each([
    { label: 'arbitrary numeric code 999', code: 999, details: 'provider sk-secret-123 failed' },
    { label: 'status OK (0) spoofed', code: grpc.status.OK, details: 'Unauthenticated' },
    { label: 'negative code -1', code: -1, details: 'Access denied' },
    { label: 'non-integer code', code: 14.5, details: 'Service unavailable' },
    { label: 'NaN code', code: Number.NaN, details: 'Service unavailable' },
    { label: 'known status with raw provider detail', code: grpc.status.UNAVAILABLE, details: 'OpenRouter key sk-or-v1-secret rejected' },
    { label: 'known status with mismatched trusted detail', code: grpc.status.PERMISSION_DENIED, details: 'Unauthenticated' },
    { label: 'HTTP status masquerading as gRPC code', code: 403, details: 'Forbidden: internal DB secret' },
  ])('sanitizes untrusted gRPC-like error ($label) to INTERNAL with empty metadata', ({ code, details }) => {
    const dirtyMeta = new grpc.Metadata();
    dirtyMeta.set('x-debug', 'secret-token');
    const raw = Object.assign(new Error(details), { code, details, metadata: dirtyMeta });
    const mapped = failure(raw);
    expect(mapped.code).toBe(grpc.status.INTERNAL);
    expect(mapped.details).toBe('Internal error');
    expect(mapped.message).toBe('Internal error');
    expect(mapped.metadata.getMap()).toEqual({});
    expect(mapped.details).not.toContain('secret');
    expect(mapped.details).not.toContain('OpenRouter');
  });

  it('maps HTTP 403 responses in HttpCore to access_denied and sanitizes secrets/unsafe messages', async () => {
    let handler: (res: import('node:http').ServerResponse) => void = (res) => {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden', message: 'Bearer sk-secret-key-99999999 rejected' }));
    };
    const server: Server = createServer((_req, res) => handler(res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const httpCore = new HttpCore({ url: `http://127.0.0.1:${port}`, secret: 'test-secret' });
    try {
      const secretErr = await httpCore.getActiveSession('00000000-0000-4000-8000-000000000001').catch((e) => e);
      expect(secretErr).toBeInstanceOf(CoreError);
      expect(secretErr.code).toBe('access_denied');
      expect(secretErr.message).toBe('access_denied');
      expect(secretErr.message).not.toContain('sk-secret');

      // Maps through native gRPC failure() to fixed PERMISSION_DENIED without leaking anything.
      const grpcMapped = failure(secretErr);
      expect(grpcMapped.code).toBe(grpc.status.PERMISSION_DENIED);
      expect(grpcMapped.details).toBe('Access denied');
      expect(grpcMapped.metadata.getMap()).toEqual({});

      // Safe 403 message preserved on CoreError, still fixed at gRPC boundary.
      handler = (res) => {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden', message: 'Нет доступа' }));
      };
      const safeErr = await httpCore.getActiveSession('00000000-0000-4000-8000-000000000001').catch((e) => e);
      expect(safeErr).toMatchObject({ code: 'access_denied', message: 'Нет доступа' });
      expect(failure(safeErr)).toMatchObject({ code: grpc.status.PERMISSION_DENIED, details: 'Access denied' });

      // Redirects are rejected so x-node-secret is never forwarded.
      handler = (res) => {
        res.writeHead(302, { location: 'http://127.0.0.1:1/steal' });
        res.end();
      };
      await expect(httpCore.catalog()).rejects.toMatchObject({ code: 'unavailable' });

      // Prototype keys never match CORE_ERROR_STATUS.
      handler = (res) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'toString', message: 'leak' }));
      };
      await expect(httpCore.catalog()).rejects.toMatchObject({ code: 'unavailable' });
    } finally {
      await httpCore.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('session runtime lease, stale epoch, and multi-node races', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('SessionJournal rejects non-finite remainingMs and coalesces gap+replay overflow safely', async () => {
    const journal = new SessionJournal(1, () => undefined);
    expect(() => journal.watch(0, Number.NaN)).toThrow(CoreError);
    expect(() => journal.watch(0, Number.POSITIVE_INFINITY)).toThrow(CoreError);
    expect(() => journal.watch(0, 0)).toThrow(CoreError);

    // Fill journal with large events so history rolls past seq 1 and replay + gap exceeds 256 KiB.
    const payload = 'x'.repeat(20_000);
    for (let i = 0; i < 60; i++) {
      journal.publish({ kind: 'answerDelta', turnId: `t${i}`, textDelta: payload });
    }
    const onClose = vi.fn();
    const reader = journal.watch(0, 10_000, onClose);
    const iter = reader[Symbol.asyncIterator]();
    const first = await iter.next();
    expect(first.done).toBe(false);
    expect(first.value).toMatchObject({ kind: 'gap', epoch: 1 });
    expect(onClose).not.toHaveBeenCalled();
    reader.close();
    journal.close(new EngineError('session_not_active'));
  });

  it('renews session near 5s runtime lease when Core stays authoritative, and expires if Core fails', async () => {
    vi.useFakeTimers();
    const core = new MemoryCore({ now: () => Date.now() });
    core.allow('lease@test.local');
    const userId = core.userByEmail('lease@test.local').id;
    const text = new FakeText();
    const engine = new MeetingEngine(testDeps({ core, sink: memorySink(), text: () => text }));
    try {
      const initial = await core.getActiveSession(userId);
      const rev = core.sessionContext(userId).revision;
      const started = await engine.startSession({
        userId,
        commandLease: initial.startCommandLease,
        opId: newId(),
        contextRevision: rev,
      });
      expect(started.canContinue).toBe(true);
      expect(started.epoch).toBe(1);

      const watchClosed = vi.fn();
      const watcher = await engine.watchSession({
        userId,
        meetingId: started.meetingId,
        expectedEpoch: started.epoch,
        commandLease: started.commandLease,
        afterSeq: 0,
        onClose: watchClosed,
      });

      // Advance past 5s while Core responds normally -> 2.5s renewal keeps runtime alive past 5s!
      await vi.advanceTimersByTimeAsync(RUNTIME_RENEW_MS + 100);
      await vi.advanceTimersByTimeAsync(RUNTIME_RENEW_MS + 100);
      expect(watchClosed).not.toHaveBeenCalled();
      expect((await engine.getActiveSession(userId)).meeting?.canContinue).toBe(true);

      // Now Core becomes unavailable: renewal must NOT extend the 5s runtime lease.
      core.failing = true;
      await vi.advanceTimersByTimeAsync(RUNTIME_LEASE_MS + 100);
      expect(watchClosed).toHaveBeenCalledWith(expect.objectContaining({ code: 'session_not_active' }));
      expect(engine.activeMeetings()).toEqual([]);
      watcher.close();
    } finally {
      await engine.shutdown();
    }
  });

  it('immediately releases runtime with access_denied when owner is revoked during renewal', async () => {
    vi.useFakeTimers();
    const core = new MemoryCore({ now: () => Date.now() });
    core.allow('revoked@test.local');
    const userId = core.userByEmail('revoked@test.local').id;
    const engine = new MeetingEngine(testDeps({ core, sink: memorySink(), text: () => new FakeText() }));
    try {
      const initial = await core.getActiveSession(userId);
      const started = await engine.startSession({
        userId,
        commandLease: initial.startCommandLease,
        opId: newId(),
        contextRevision: core.sessionContext(userId).revision,
      });
      const watchClosed = vi.fn();
      const watcher = await engine.watchSession({
        userId,
        meetingId: started.meetingId,
        expectedEpoch: started.epoch,
        commandLease: started.commandLease,
        afterSeq: 0,
        onClose: watchClosed,
      });

      core.disallow('revoked@test.local');
      await vi.advanceTimersByTimeAsync(RUNTIME_RENEW_MS + 50);
      expect(watchClosed).toHaveBeenCalledWith(expect.objectContaining({ code: 'access_denied' }));
      expect(engine.activeMeetings()).toEqual([]);
      watcher.close();
    } finally {
      await engine.shutdown();
    }
  });

  it('rejects stale epoch commands and fences multi-node takeover across two engines', async () => {
    const core = new MemoryCore();
    core.allow('race@test.local');
    const token = await core.issueToken('race@test.local');
    const userId = core.userByEmail('race@test.local').id;
    const text = new FakeText();
    text.behaviors['*'] = { firstTokenMs: 1, tokenMs: 1, text: 'ответ' };

    const engineA = new MeetingEngine(testDeps({ core, sink: memorySink(), text: () => text }));
    const engineB = new MeetingEngine(testDeps({ core, sink: memorySink(), text: () => text }));
    const verifier = createVerifier(core);
    const handlersA = nativeMeetingHandlers(engineA, verifier);
    const unaryA = (method: string, request: object): Promise<any> => new Promise((resolve, reject) => {
      handlersA[method]!(new Call(request, token) as any, ((err: unknown, value: object) => err ? reject(err) : resolve(value)) as any);
    });

    try {
      const rev = core.sessionContext(userId).revision;
      const initial = await core.getActiveSession(userId);
      const startedA = await engineA.startSession({
        userId,
        commandLease: initial.startCommandLease,
        opId: newId(),
        contextRevision: rev,
      });
      expect(startedA.epoch).toBe(1);
      expect(startedA.canContinue).toBe(true);

      // Stale/wrong epoch rejected immediately via gRPC with NOT_FOUND.
      await expect(unaryA('setAutoAnswer', {
        meetingId: startedA.meetingId,
        expectedEpoch: 2,
        commandLease: startedA.commandLease,
        opId: newId(),
        enabled: true,
      })).rejects.toMatchObject({ code: grpc.status.NOT_FOUND, details: 'Meeting not found' });

      const watchAClosed = vi.fn();
      const watcherA = await engineA.watchSession({
        userId,
        meetingId: startedA.meetingId,
        expectedEpoch: 1,
        commandLease: startedA.commandLease,
        afterSeq: 0,
        onClose: watchAClosed,
      });

      // Node B initiates takeover via resumeSession (bumps epoch 1 -> 2 and drains RUNTIME_DRAIN_MS).
      const resumedB = await engineB.resumeSession({
        userId,
        meetingId: startedA.meetingId,
        expectedEpoch: 1,
        commandLease: startedA.commandLease,
        opId: newId(),
        contextRevision: rev,
      });
      expect(resumedB.epoch).toBe(2);
      expect(resumedB.canContinue).toBe(true);

      // Node A's watcher must be terminated during the drain window and Node A must release epoch 1.
      await vi.waitFor(() => {
        expect(watchAClosed).toHaveBeenCalledWith(expect.objectContaining({ code: 'session_not_active' }));
        expect(engineA.activeMeetings()).toEqual([]);
      }, { timeout: RUNTIME_DRAIN_MS });

      // Any late command to Node A with stale epoch 1 is rejected with NOT_FOUND.
      await expect(unaryA('setAutoAnswer', {
        meetingId: startedA.meetingId,
        expectedEpoch: 1,
        commandLease: startedA.commandLease,
        opId: newId(),
        enabled: true,
      })).rejects.toMatchObject({ code: grpc.status.NOT_FOUND, details: 'Meeting not found' });

      // Stale epoch endSession on Core also fails with FAILED_PRECONDITION, leaving Node B's epoch 2 active!
      await expect(unaryA('endSession', {
        meetingId: startedA.meetingId,
        expectedEpoch: 1,
        commandLease: startedA.commandLease,
        opId: newId(),
      })).rejects.toMatchObject({ code: grpc.status.FAILED_PRECONDITION, details: 'Meeting state changed' });

      // Node B remains the sole active owner of epoch 2.
      const activeOnB = await engineB.getActiveSession(userId);
      expect(activeOnB.meeting).toMatchObject({
        meetingId: startedA.meetingId,
        epoch: 2,
        state: 'active',
        canContinue: true,
      });
      watcherA.close();
    } finally {
      await engineA.shutdown();
      await engineB.shutdown();
      await verifier.stop();
    }
  }, 15_000);
});
