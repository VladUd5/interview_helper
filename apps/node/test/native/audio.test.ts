import { EventEmitter } from 'node:events';
import * as grpc from '@grpc/grpc-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVerifier, type Verifier } from '../../src/compat/auth.js';
import { MemoryCore } from '../../src/core/memory-core.js';
import { EngineError, MeetingEngine, type LaneHandle, type UtteranceOut } from '../../src/engine/engine.js';
import { nativeAudioHandlers } from '../../src/native/audio.js';
import { FakeSpeech } from '../../src/providers/speech-fake.js';
import { testDeps } from '../helpers/deps.js';

class Call extends EventEmitter {
  metadata = new grpc.Metadata();
  cancelled = false;
  blocked = false;
  chunks: any[] = [];
  failure: grpc.ServiceError | undefined;
  pause = vi.fn();
  resume = vi.fn();
  write = vi.fn((chunk: any) => { this.chunks.push(chunk); return !this.blocked; });
  end = vi.fn();
  constructor(token = 'valid') {
    super();
    if (token) this.metadata.set('authorization', `Bearer ${token}`);
    this.on('error', (error) => { this.failure = error; });
  }
  cancel() { this.cancelled = true; this.emit('cancelled'); }
}
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { promise, resolve }; };
const utterance = (text = 'hello'): UtteranceOut => ({ id: 'u', meetingId: 'meeting', lane: 'me', text, confidence: 1, startSec: 0.25, endSec: 0.5, verdict: null, questionConfidence: 0, autoTriggered: false });
const open = (c: Call, track: number = 1) => c.emit('data', { open: { meetingId: 'meeting', track }, frame: 'open' });

// Real engine tests below verify active-only and stale-handle guarantees at the shared boundary.
describe('native audio transport', () => {
  let attach: ReturnType<typeof vi.fn<MeetingEngine['attachLane']>>;
  let audio: LaneHandle['audio'];
  let close: LaneHandle['close'];
  let verifier: Verifier;
  let handler: grpc.handleBidiStreamingCall<any, any>;
  beforeEach(() => {
    audio = vi.fn<(pcm: Buffer) => void>(); close = vi.fn<() => void>();
    attach = vi.fn<MeetingEngine['attachLane']>().mockResolvedValue({ audio, close });
    verifier = { verify: vi.fn(async () => ({ userId: 'owner', email: 'owner@test.local', role: 'user' })) } as unknown as Verifier;
    handler = nativeAudioHandlers({ attachLane: attach } as unknown as MeetingEngine, verifier).streamAudio as grpc.handleBidiStreamingCall<any, any>;
  });
  const start = async (token = 'valid') => {
    const c = new Call(token); handler(c as any);
    await vi.waitFor(() => expect(token ? c.resume : c.failure).toBeDefined());
    // Authentication must finish before a fake stream emits data (real Readable obeys pause).
    await Promise.resolve(); await Promise.resolve();
    return c;
  };
  const ready = async (c: Call) => { open(c); await vi.waitFor(() => expect(c.chunks).toEqual([{ ready: {} }])); };
  afterEach(() => vi.restoreAllMocks());

  it('pauses reads during auth and attach, then sends ready before accepting PCM', async () => {
    const gate = deferred<LaneHandle>(); attach.mockReturnValue(gate.promise);
    const c = await start(); open(c);
    expect(c.pause).toHaveBeenCalledTimes(2); expect(c.chunks).toEqual([]); expect(audio).not.toHaveBeenCalled();
    expect(attach).toHaveBeenCalledWith(expect.objectContaining({ meetingId: 'meeting', userId: 'owner', lane: 'me', activeOnly: true }));
    gate.resolve({ audio, close }); await vi.waitFor(() => expect(c.chunks).toEqual([{ ready: {} }]));
    c.emit('data', { pcm: Buffer.alloc(640), frame: 'pcm' }); expect(audio).toHaveBeenCalledOnce();
    expect(c.resume).toHaveBeenCalledTimes(2); c.cancel();
  });
  it.each(['', 'invalid'])('requires verified strict bearer metadata (%s)', async (token) => {
    if (token) vi.mocked(verifier.verify).mockRejectedValue(new Error('token secret'));
    const c = await start(token);
    await vi.waitFor(() => expect(c.failure?.code).toBe(grpc.status.UNAUTHENTICATED));
    expect(attach).not.toHaveBeenCalled(); expect(c.failure?.message).not.toContain('secret');
  });
  it('rejects duplicate authorization and never trusts body identity', async () => {
    const c = new Call(); c.metadata.add('authorization', 'Bearer second'); handler(c as any);
    await vi.waitFor(() => expect(c.failure?.code).toBe(grpc.status.UNAUTHENTICATED)); expect(attach).not.toHaveBeenCalled();
  });
  it.each([{}, { pcm: Buffer.alloc(640) }, { open: { meetingId: '', track: 1 } }, { open: { meetingId: ' bad ', track: 1 } }, { open: { meetingId: 'meeting', track: 0 } }, { open: { meetingId: 'meeting', track: 3 } }, { open: { meetingId: 'meeting', track: 1 }, pcm: Buffer.alloc(2) }])('invalid opening frame never attaches (%j)', async (frame) => {
    const c = await start(); c.emit('data', frame);
    expect(c.failure?.code).toBe(grpc.status.INVALID_ARGUMENT); expect(attach).not.toHaveBeenCalled();
  });
  it.each([Buffer.alloc(0), Buffer.alloc(3), Buffer.alloc(6402)])('rejects invalid PCM size %s without forwarding', async (pcm) => {
    const c = await start(); await ready(c); c.emit('data', { pcm });
    expect(c.failure?.code).toBe(grpc.status.INVALID_ARGUMENT); expect(audio).not.toHaveBeenCalled(); expect(close).toHaveBeenCalledOnce();
  });
  it('accepts a 6400-byte boundary chunk and rejects a second open', async () => {
    const c = await start(); await ready(c); c.emit('data', { pcm: Buffer.alloc(6400) }); expect(audio).toHaveBeenCalledOnce();
    open(c, 2); expect(c.failure?.code).toBe(grpc.status.INVALID_ARGUMENT); expect(attach).toHaveBeenCalledOnce();
  });
  it.each([1, 2])('maps track %s to a separate source and milliseconds', async (track) => {
    const c = await start(); open(c, track); await vi.waitFor(() => expect(c.chunks).toHaveLength(1));
    const args = attach.mock.calls[0]![0]; expect(args.lane).toBe(track === 1 ? 'me' : 'them');
    args.onUtterance(utterance());
    expect(c.chunks[1]).toEqual({ utterance: { id: 'u', track, text: 'hello', startMs: 250, endMs: 500 } }); c.cancel();
  });
  it.each(['cancelled', 'close', 'error'])('releases a handle acquired after %s during attach', async (event) => {
    const gate = deferred<LaneHandle>(); attach.mockReturnValue(gate.promise);
    const c = await start(); open(c); c.emit(event, ...(event === 'error' ? [new Error('transport')] : []));
    gate.resolve({ audio, close }); await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(c.chunks).toEqual([]); expect(c.end).not.toHaveBeenCalled(); expect(c.listenerCount('data')).toBe(0);
  });
  it('does not acquire a handle after cancellation during authentication', async () => {
    const gate = deferred<{ userId: string; email: string; role: 'user' }>(); vi.mocked(verifier.verify).mockReturnValue(gate.promise);
    const c = new Call(); handler(c as any); c.cancel(); gate.resolve({ userId: 'owner', email: 'owner@test.local', role: 'user' });
    await Promise.resolve(); await Promise.resolve(); expect(attach).not.toHaveBeenCalled(); expect(c.resume).not.toHaveBeenCalled();
  });
  it('never retries a write(false), queues in order and flushes already received output on half-close', async () => {
    const c = await start(); c.blocked = true; open(c); await vi.waitFor(() => expect(c.chunks).toEqual([{ ready: {} }]));
    const args = attach.mock.calls[0]![0]; args.onUtterance(utterance('first')); args.onUtterance(utterance('second'));
    c.emit('end'); args.onUtterance(utterance('late')); expect(c.end).not.toHaveBeenCalled(); expect(c.chunks).toHaveLength(1);
    c.blocked = false; c.emit('drain');
    expect(c.chunks.map((v) => v.utterance?.text ?? 'ready')).toEqual(['ready', 'first', 'second']);
    expect(c.end).toHaveBeenCalledOnce(); expect(close).toHaveBeenCalledOnce(); expect(c.listenerCount('drain')).toBe(0);
  });
  it('half-close does not wait for provider flush or later utterances', async () => {
    const c = await start(); await ready(c); c.emit('end');
    attach.mock.calls[0]![0].onUtterance(utterance('late'));
    expect(c.end).toHaveBeenCalledOnce(); expect(close).toHaveBeenCalledOnce(); expect(c.chunks).toHaveLength(1);
  });
  it.each(['count', 'bytes'])('fails bounded output queue by %s while ready is blocked', async (bound) => {
    const c = await start(); c.blocked = true; open(c); await vi.waitFor(() => expect(c.chunks).toHaveLength(1));
    const { onUtterance } = attach.mock.calls[0]![0];
    if (bound === 'bytes') onUtterance(utterance('я'.repeat(150_000)));
    else for (let i = 0; i < 1000; i++) onUtterance(utterance(''));
    expect(c.failure?.code).toBe(grpc.status.RESOURCE_EXHAUSTED); expect(close).toHaveBeenCalledOnce();
    expect(c.listenerCount('drain')).toBe(0); c.emit('drain'); expect(c.chunks).toHaveLength(1);
  });
  it.each([[undefined, grpc.status.ABORTED], [new EngineError('session_not_active'), grpc.status.NOT_FOUND], [new EngineError('restarting'), grpc.status.UNAVAILABLE]])('onEnd %s is explicit status %s even after half-close blocked on drain', async (error, code) => {
    const c = await start(); c.blocked = true; open(c); await vi.waitFor(() => expect(c.chunks).toHaveLength(1)); c.emit('end');
    attach.mock.calls[0]![0].onEnd(error);
    expect(c.failure?.code).toBe(code); expect(c.end).not.toHaveBeenCalled(); expect(c.listenerCount('drain')).toBe(0); expect(close).toHaveBeenCalledOnce();
  });
  it('uses safe failure mapping and releases all stream listeners on failed attach', async () => {
    attach.mockRejectedValue(new Error('secret provider failure')); const c = await start(); open(c);
    await vi.waitFor(() => expect(c.failure?.code).toBe(grpc.status.INTERNAL)); expect(c.failure?.message).not.toContain('secret');
    for (const event of ['data', 'end', 'drain', 'close', 'cancelled']) expect(c.listenerCount(event)).toBe(0);
  });
});

describe('native audio shared engine boundary', () => {
  let engine: MeetingEngine;
  let core: MemoryCore;
  let speech: FakeSpeech;
  let userId: string;
  beforeEach(async () => {
    core = new MemoryCore(); core.allow('audio@test.local'); await core.issueToken('audio@test.local'); userId = core.userByEmail('audio@test.local').id;
    speech = new FakeSpeech(); engine = new MeetingEngine(testDeps({ core, speech }));
  });
  afterEach(async () => { await engine.shutdown(); });
  it('activeOnly never restores unknown, closed or foreign meetings or opens a provider', async () => {
    const stale = await core.openMeeting({ userId, title: 'stale' }); const active = await engine.openMeeting({ userId, title: 'active', autoAnswer: false });
    const resume = vi.spyOn(core, 'resumeMeeting');
    for (const [meetingId, owner] of [[stale.meetingId, userId], [active.meetingId, 'foreign'], ['unknown', userId]]) {
      await expect(engine.attachLane({ meetingId: meetingId!, userId: owner!, lane: 'me', activeOnly: true, onUtterance() {}, onEnd() {} })).rejects.toMatchObject({ code: 'session_not_active' });
    }
    await engine.closeMeeting({ meetingId: active.meetingId, userId });
    await expect(engine.attachLane({ ...active, userId, lane: 'me', activeOnly: true, onUtterance() {}, onEnd() {} })).rejects.toMatchObject({ code: 'session_not_active' });
    expect(resume).not.toHaveBeenCalled(); expect(speech.streams('me')).toEqual([]);
  });
  it('stale handles cannot send bytes or detach the replacement, and provider lives until meeting close', async () => {
    const { meetingId } = await engine.openMeeting({ userId, title: 'audio', autoAnswer: false }); const ended = vi.fn();
    const args = { meetingId, userId, lane: 'me' as const, onUtterance() {}, activeOnly: true };
    const first = await engine.attachLane({ ...args, onEnd: ended }); first.audio(Buffer.alloc(640));
    const second = await engine.attachLane({ ...args, onEnd() {} });
    expect(ended).toHaveBeenCalledOnce(); const provider = speech.streams('me')[0]!; const bytes = provider.bytes;
    first.audio(Buffer.alloc(640)); first.close(); expect(provider.bytes).toBe(bytes); expect(engine.activeLanes()).toBe(1);
    second.audio(Buffer.alloc(640)); expect(provider.bytes).toBe(bytes + 640); second.close(); second.audio(Buffer.alloc(640));
    expect(engine.activeLanes()).toBe(0); expect(provider.bytes).toBe(bytes + 640); expect(provider.closed).toBe(false);
    await engine.closeMeeting({ meetingId, userId }); expect(provider.closed).toBe(true);
  });
});
