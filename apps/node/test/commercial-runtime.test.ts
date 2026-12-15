import { createHmac, randomUUID } from 'node:crypto';
import * as grpc from '@grpc/grpc-js';
import { connect } from '@ia/testclient/raw';
import type { Snapshot, TextModel } from '@ia/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeMeetingService } from '../src/native/proto.js';
import { buildNode } from '../src/node.js';
import { HttpCore } from '../src/core/http-core.js';
import { MemoryCore } from '../src/core/memory-core.js';
import type { RuntimeReserve, RuntimeSettle } from '../src/core/runtime-usage.js';
import type { TextRequest } from '../src/providers/text.js';
import { audioStream, call, collect } from './harness.js';

const spies = vi.hoisted(() => ({
  text: vi.fn(async function* (_req: TextRequest) {
    yield { type: 'delta' as const, text: 'local fixture' };
    yield { type: 'usage' as const, in: 3, out: 2 };
  }),
  audio: vi.fn(), close: vi.fn(), abort: vi.fn(), open: vi.fn(),
  warm: vi.fn(), probe: vi.fn(),
}));
vi.mock('../src/providers/registry.js', () => ({
  createProviders: () => ({
    speech: { open: (...args: unknown[]) => { spies.open(...args); return { write: spies.audio, close: spies.close, abort: spies.abort }; } },
    text: () => ({ stream: spies.text, warm: spies.warm, transportProbe: spies.probe }),
    closeText: async () => undefined,
  }),
}));

const secret = 'local-runtime-test';
const log = pino({ level: 'silent' });
const NativeClient = grpc.makeGenericClientConstructor(nativeMeetingService, 'MeetingService');
const model = (key: string): TextModel => ({
  key, provider: 'stub', model: key, reasoning: 'off', firstTokenDeadlineMs: 5_000,
});
const models: Snapshot['models'] = {
  speech: { key: 'speech', provider: 'deepgram', model: 'stt' },
  text: { primary: model('primary'), fallbacks: [model('fallback'), model('fallback-2')] },
  vision: { primary: model('vision'), fallbacks: [model('vision-fallback'), model('vision-fallback-2')] },
  fast: model('fast'),
};
const fixtureJpeg = Buffer.from('ffd8ffc0000b080001000101011100ffda0008010100003f0000ffd9', 'hex');

function lease(owner: string, scope: string): string {
  const payload = Buffer.from(JSON.stringify({ owner, scope, expires: Date.now() + 60_000, window: randomUUID() })).toString('base64url');
  return `${payload}.${createHmac('sha256', secret).update(`desktop-command-v1.${payload}`).digest('base64url')}`;
}

function done(stream: any): Promise<{ text: string; code: number }> {
  return new Promise(resolve => {
    let text = '';
    stream.on('data', (frame: { textDelta?: string }) => { text += frame.textDelta ?? ''; });
    stream.on('error', () => {});
    stream.once('status', ({ code }: grpc.StatusObject) => resolve({ text, code }));
  });
}

describe('commercial Node with real HTTP and native / legacy gRPC transport', () => {
  let app: FastifyInstance, node: ReturnType<typeof buildNode>, transport: HttpCore;
  let client: InstanceType<typeof NativeClient>, legacy: ReturnType<typeof connect>;
  let auth: grpc.Metadata, meetingId: string, userId: string, commandLease: string, token: string;
  let revoked: boolean, ownerChecks: string[], attempts: RuntimeReserve[], settled: RuntimeSettle[];
  let denied: Set<string>, speechUnits: number | undefined;

  beforeEach(async () => {
    vi.clearAllMocks();
    revoked = false; denied = new Set(); speechUnits = undefined; ownerChecks = []; attempts = []; settled = [];
    const memory = new MemoryCore();
    memory.allow('runtime@example.test');
    token = await memory.issueToken('runtime@example.test');
    userId = memory.userByEmail('runtime@example.test').id;
    meetingId = randomUUID();
    commandLease = lease(userId, `${meetingId}:1`);
    const ref = { meetingId, title: 'Fixture', startedAtUnixMs: Date.now(), state: 'active', epoch: 1,
      contextRevision: 'fixture', commandLease, canContinue: false, canResume: true };
    app = Fastify();
    app.get('/internal/runtime/mode', async () => ({ mode: 'commercial', runtimeVersion: 1 }));
    app.get('/internal/auth/jwks', async () => memory.jwks());
    app.register(async r => {
      r.addHook('onRequest', (req, reply, next) => {
        ownerChecks.push(req.url.split('?')[0]!);
        if (revoked || req.headers.authorization !== `Bearer ${token}` || req.headers['x-node-secret'] !== secret) {
          return reply.code(403).send({ error: 'access_denied' });
        }
        next();
      });
      r.post('/auth/verify', async req => {
        expect(req.body).toMatchObject({ userId, requireConsent: true });
        return { user: { id: userId } };
      });
      r.get('/desktop/active', async () => ({ meeting: ref, startCommandLease: lease(userId, 'start') }));
      r.post<{ Body: { runtimeId: string } }>('/desktop/start', async req => ({
        meeting: ref, runtimeId: req.body.runtimeId,
        snapshot: { meetingId, userId, language: 'en', models, context: { text: '', terms: [] }, settings: { dualAnswer: false } },
      }));
      r.post('/desktop/document-search', async () => ({ fragments: [] }));
      r.post('/runtime/check', async () => ({ ok: true }));
      r.post<{ Body: RuntimeReserve }>('/runtime/reserve', async (req, reply) => {
        const input = req.body;
        attempts.push(input);
        if (denied.has(input.route.key) || denied.has(input.route.kind)) {
          return reply.code(403).send({ error: 'access_denied' });
        }
        const seconds = input.seconds === undefined ? undefined : speechUnits ?? input.seconds;
        return { id: randomUUID(), units: seconds ?? 1,
          expiresAt: new Date(Date.now() + (seconds ?? 30) * 1000).toISOString(), duplicate: false };
      });
      r.post('/desktop/summary/claim', async () => ({ job: {
        token: randomUUID(), choice: models.text, language: 'en', source: 'closed meeting fixture',
      } }));
      r.post<{ Body: { text: string | null } }>('/desktop/summary/finish', async req =>
        req.body.text ? { state: 'ready', text: req.body.text } : { state: 'failed' });
    }, { prefix: '/internal' });
    app.post<{ Body: RuntimeSettle }>('/internal/runtime/settle', async req => {
      expect(req.headers['x-node-secret']).toBe(secret);
      settled.push(req.body);
      return { ok: true };
    });
    app.post('/internal/events', async () => ({ ok: true }));
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    transport = new HttpCore({ url, secret });
    node = buildNode({ core: transport, log, env: {
      ACCESS_MODE: 'commercial', SPEECH_PROVIDER: 'deepgram', CORE_URL: url, NODE_SECRET: secret,
      HTTP_PORT: '0', GRPC_PORT: '0', RUN_PAID_LATENCY_PROBES: '1', DOCUMENT_SEARCH_MS: '150',
      RACE_ON_DEADLINE: '0',
    } });
    const { addr } = await node.start();
    client = new NativeClient(addr, grpc.credentials.createInsecure());
    legacy = connect(addr, { token });
    auth = new grpc.Metadata(); auth.set('authorization', `Bearer ${token}`);
  });

  afterEach(async () => {
    client?.close(); legacy?.close();
    await node?.stop();
    await transport?.close();
    await app?.close();
  });

  const unary = (method: string, input: object, metadata = auth) => new Promise<any>((resolve, reject) => {
    (client as any)[method](input, metadata, (error: Error | null, response: unknown) => error ? reject(error) : resolve(response));
  });
  const start = async () => {
    const active = await unary('getActiveMeeting', {});
    return unary('startSession', { commandLease: active.startCommandLease, contextRevision: 'fixture', opId: randomUUID() });
  };
  const scope = () => ({ meetingId, expectedEpoch: 1, commandLease });
  const audio = (track: number) => {
    const stream = (client as any).streamAudio(auth);
    stream.on('error', () => {}); // terminal status is asserted separately
    stream.write({ open: { ...scope(), track } });
    return stream;
  };

  it('denies unauthenticated and old native/legacy entry points without initializing providers or probes', async () => {
    await expect(unary('openMeeting', { title: 'old' }, new grpc.Metadata())).rejects.toMatchObject({ code: grpc.status.UNAUTHENTICATED });
    await expect(unary('openMeeting', { title: 'old' })).rejects.toMatchObject({ code: grpc.status.PERMISSION_DENIED });
    await expect(call(legacy.client, 'createSession', { title: 'old' })).rejects.toMatchObject({ code: grpc.status.PERMISSION_DENIED });
    const bad = audioStream(legacy.client, { sessionId: meetingId, data: Buffer.alloc(640) });
    bad.end();
    await expect(bad.outcome).resolves.toMatchObject({ error: { code: grpc.status.PERMISSION_DENIED } });
    await expect(collect(legacy.client.sendManualMessage({ sessionId: meetingId, text: 'legacy' })))
      .resolves.toMatchObject({ error: { code: grpc.status.PERMISSION_DENIED } });
    await expect(collect(legacy.client.sendImage({ sessionId: meetingId, imageData: fixtureJpeg, imageFormat: 'jpeg' })))
      .resolves.toMatchObject({ error: { code: grpc.status.PERMISSION_DENIED } });
    expect(attempts).toEqual([]);
    for (const spy of [spies.open, spies.text, spies.warm, spies.probe]) expect(spy).not.toHaveBeenCalled();
  });

  it('reserves before text, vision, fallback and summary (no provider call for a denied route)', async () => {
    await expect(start()).resolves.toMatchObject({ canContinue: true });
    denied.add('text'); denied.add('vision');
    const input = { ...scope(), text: 'Question', opId: randomUUID() };
    await done((client as any).askText(input, auth));
    await done((client as any).askImage({ ...scope(), opId: randomUUID(), previewExpiresAtUnixMs: Date.now() + 10_000,
      mime: 'image/jpeg', image: fixtureJpeg }, auth));
    await expect(unary('summarizeSession', { meetingId })).resolves.toMatchObject({ state: 'failed' });
    expect(attempts.map(a => a.route.kind)).toEqual(['text', 'text', 'text', 'vision', 'vision', 'vision', 'text', 'text', 'text']);
    expect(spies.text).not.toHaveBeenCalled();

    denied.clear(); denied.add('primary');
    const allowed = { ...input, opId: randomUUID() };
    const response = await done((client as any).askText(allowed, auth));
    expect(response).toMatchObject({ text: 'local fixture', code: grpc.status.OK });
    expect(spies.text).toHaveBeenCalledOnce();
    expect(spies.text).toHaveBeenCalledWith(expect.objectContaining({ model: 'fallback', maxTokens: 1024 }));
    await vi.waitFor(() => expect(settled).toContainEqual(expect.objectContaining({ used: 1, usage: { in: 3, out: 2 } })));
    await done((client as any).askText(allowed, auth)); // same native operation must not dispatch/charge again
    expect(spies.text).toHaveBeenCalledOnce();
    expect(ownerChecks).toContain('/internal/desktop/document-search');
  });

  it('denies both STT channels before opening sockets when quota is denied', async () => {
    await start();
    denied.add('speech');
    const one = audio(1), two = audio(2);
    await expect(Promise.all([done(one), done(two)])).resolves.toEqual([
      { text: '', code: grpc.status.PERMISSION_DENIED }, { text: '', code: grpc.status.PERMISSION_DENIED },
    ]);
    expect(attempts).toHaveLength(1);
    expect(spies.open).not.toHaveBeenCalled();
  });

  it('uses a shared slice for both tracks, stops on revocation and settles once', async () => {
    await start();
    const one = audio(1), two = audio(2);
    await Promise.all([one, two].map(stream => new Promise<void>((resolve, reject) => {
      stream.once('data', () => resolve());
      stream.once('error', reject);
    })));
    const ended = Promise.all([done(one), done(two)]);
    const pcm = Buffer.alloc(640);
    one.write({ pcm }); two.write({ pcm });
    await vi.waitFor(() => expect(spies.audio).toHaveBeenCalledTimes(2));
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ seconds: 10, scope: { meetingId, epoch: 1 } });
    revoked = true;
    await expect(ended).resolves.toEqual([
      { text: '', code: grpc.status.PERMISSION_DENIED }, { text: '', code: grpc.status.PERMISSION_DENIED },
    ]);
    expect(spies.abort).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(settled).toEqual([expect.objectContaining({ used: 1, providerStarted: true })]));
    expect(spies.audio).toHaveBeenCalledTimes(2);
  }, 8_000);

  it('disconnects and reconnects one channel without double reservation, then cuts off at renewal failure', async () => {
    speechUnits = 1;
    await start();
    const attach = async () => {
      const stream = audio(1);
      await new Promise<void>((resolve, reject) => {
        stream.once('data', () => resolve());
        stream.once('error', reject);
      });
      return stream;
    };
    const first = await attach();
    first.write({ pcm: Buffer.alloc(640) });
    await vi.waitFor(() => expect(spies.audio).toHaveBeenCalledOnce());
    const disconnected = done(first);
    first.end();
    await expect(disconnected).resolves.toMatchObject({ code: grpc.status.OK });
    expect(spies.abort).toHaveBeenCalledOnce();

    const resumed = await attach();
    const closed = done(resumed);
    resumed.write({ pcm: Buffer.alloc(640) });
    await vi.waitFor(() => expect(spies.audio).toHaveBeenCalledTimes(2));
    expect(attempts).toHaveLength(1);
    denied.add('speech');
    await expect(closed).resolves.toMatchObject({ code: grpc.status.PERMISSION_DENIED });
    expect(attempts).toHaveLength(2);
    expect(spies.open).toHaveBeenCalledTimes(2);
    expect(spies.abort).toHaveBeenCalledTimes(2);
    expect(settled).toEqual([expect.objectContaining({ used: 1, audio: {
      me: { started: true, bytes: 1280 }, them: { started: false, bytes: 0 },
    } })]);
  });

  it('aborts an in-flight text stream and denies newly authenticated requests after revocation', async () => {
    const aborted = vi.fn();
    spies.text.mockImplementationOnce(async function* (request) {
      yield { type: 'delta', text: 'local fixture' };
      await new Promise<void>(resolve => {
        if (request.signal.aborted) resolve();
        else request.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      aborted();
    });
    await start();
    const stream = (client as any).askText({ ...scope(), text: 'Question', opId: randomUUID() }, auth);
    const ended = done(stream);
    await vi.waitFor(() => expect(spies.text).toHaveBeenCalledOnce());
    revoked = true;
    await expect(unary('getActiveMeeting', {})).rejects.toMatchObject({ code: grpc.status.PERMISSION_DENIED });
    const terminal = await ended;
    expect([grpc.status.PERMISSION_DENIED, grpc.status.UNAVAILABLE]).toContain(terminal.code);
    await vi.waitFor(() => expect(aborted).toHaveBeenCalledOnce());
    expect(attempts).toHaveLength(1);
  }, 8_000);
});

describe('beta Node authorization over HttpCore', () => {
  let app: FastifyInstance, node: ReturnType<typeof buildNode>, core: HttpCore;
  let legacy: ReturnType<typeof connect>, client: InstanceType<typeof NativeClient>;
  let verification: 'ok' | 'unauthorized' | 'unavailable', verificationCalls: number;
  let auth: grpc.Metadata, meetingId: string;

  async function setup(options: { pre015?: boolean; ttlSec?: number } = {}) {
    vi.clearAllMocks();
    verification = 'ok'; verificationCalls = 0;
    const memory = new MemoryCore();
    memory.allow('beta@example.test');
    const token = await memory.issueToken('beta@example.test', { ttlSec: options.ttlSec });
    const userId = memory.userByEmail('beta@example.test').id;
    meetingId = randomUUID();
    app = Fastify();
    if (!options.pre015) {
      app.get('/internal/runtime/mode', async () => ({ mode: 'beta', runtimeVersion: 1 }));
      app.post('/internal/auth/verify', async (req, reply) => {
        expect(req.headers['x-node-secret']).toBe(secret);
        expect(req.headers.authorization).toBe(`Bearer ${token}`);
        expect(req.body).toEqual({ userId, requireConsent: false });
        verificationCalls += 1;
        if (verification === 'unauthorized') return reply.code(401).send({ error: 'unauthorized' });
        if (verification === 'unavailable') return reply.code(503).send({ error: 'unavailable' });
        return { user: { id: userId } };
      });
    }
    app.get('/internal/auth/jwks', async () => memory.jwks());
    app.post('/internal/meetings', async () => ({
      meetingId, userId, language: 'en', models, context: { text: '', terms: [] }, settings: { dualAnswer: false },
    }));
    app.post('/internal/events', async () => ({ ok: true }));
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    core = new HttpCore({ url, secret });
    node = buildNode({ core, log, env: { GRPC_PORT: '0', HTTP_PORT: '0' } });
    const { addr } = await node.start();
    legacy = connect(addr, { token });
    client = new NativeClient(addr, grpc.credentials.createInsecure());
    auth = new grpc.Metadata(); auth.set('authorization', `Bearer ${token}`);
    await call(legacy.client, 'createSession', { title: 'beta' });
  }

  afterEach(async () => {
    legacy?.close(); client?.close();
    await node?.stop();
    await core?.close();
    await app?.close();
  });

  async function startAudio() {
    const old = audioStream(legacy.client, { sessionId: meetingId, speaker: 'user', format: 'pcm', data: Buffer.alloc(640) });
    const native = (client as any).streamAudio(auth);
    const nativeEnded = done(native);
    native.write({ open: { meetingId, track: 2 } });
    native.write({ pcm: Buffer.alloc(640) });
    await vi.waitFor(() => expect(spies.audio).toHaveBeenCalledTimes(2));
    return { old, nativeEnded };
  }

  it('ends existing legacy and native audio on a canonical 401 and rejects new use of the same token', async () => {
    await setup();
    const { old, nativeEnded } = await startAudio();
    verification = 'unauthorized';
    await expect(old.outcome).resolves.toMatchObject({ error: { code: grpc.status.PERMISSION_DENIED } });
    await expect(nativeEnded).resolves.toMatchObject({ code: grpc.status.PERMISSION_DENIED });
    expect(spies.abort).toHaveBeenCalledTimes(2);
    expect(verificationCalls).toBeGreaterThan(1);
    await expect(call(legacy.client, 'createSession', { title: 'beta' })).rejects.toMatchObject({ code: grpc.status.PERMISSION_DENIED });
  }, 8_000);

  it('does not extend beta audio access when Core verification becomes unavailable', async () => {
    await setup();
    const { old, nativeEnded } = await startAudio();
    verification = 'unavailable';
    await expect(old.outcome).resolves.toMatchObject({ error: { code: grpc.status.UNAVAILABLE } });
    await expect(nativeEnded).resolves.toMatchObject({ code: grpc.status.UNAVAILABLE });
    expect(spies.abort).toHaveBeenCalledTimes(2);
  }, 8_000);

  it('accepts a pre-015 Core without verification routes but still stops both streams at JWT expiry', async () => {
    await setup({ pre015: true, ttlSec: 3 });
    const { old, nativeEnded } = await startAudio();
    await expect(old.outcome).resolves.toMatchObject({ error: { code: grpc.status.PERMISSION_DENIED } });
    await expect(nativeEnded).resolves.toMatchObject({ code: grpc.status.PERMISSION_DENIED });
    expect(spies.abort).toHaveBeenCalledTimes(2);
    await expect(call(legacy.client, 'createSession', { title: 'beta' })).rejects.toMatchObject({ code: grpc.status.UNAUTHENTICATED });
  }, 8_000);
});
