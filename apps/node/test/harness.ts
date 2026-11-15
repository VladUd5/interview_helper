import * as grpc from '@grpc/grpc-js';
import { createGrpcServer, type Handlers } from '../src/compat/server.js';
import { createHttpServer } from '../src/compat/http.js';
import { connect } from '@ia/testclient/raw';
import { loadConfig, type NodeConfig } from '../src/config.js';
import { createVerifier, type Verifier } from '../src/compat/auth.js';
import { buildHandlers } from '../src/compat/handlers/index.js';
import { MemoryCore } from '../src/core/memory-core.js';
import { MeetingEngine } from '../src/engine/engine.js';
import pino, { type Logger } from 'pino';
import { Outbox } from '../src/engine/outbox.js';
import { testDeps } from './helpers/deps.js';
import { FakeSpeech, type FakeUtterance } from '../src/providers/speech-fake.js';
import { FakeText, type FakeBehavior } from '../src/providers/text-fake.js';
import type { TextProviders } from '../src/providers/text.js';

/** Dependencies of the node; later tasks extend it (core, engine, providers). */
export type NodeDeps = {
  core: MemoryCore;
  engine: MeetingEngine;
  config: NodeConfig;
  verifier: Verifier;
  handlers: Handlers;
};

export async function startNode(overrides: Partial<NodeDeps> = {}) {
  const core = overrides.core ?? new MemoryCore();
  const config = overrides.config ?? loadConfig({});
  const verifier = overrides.verifier ?? createVerifier(core);
  const engine = overrides.engine ?? new MeetingEngine(testDeps({ core, config: config.engine }));
  await verifier.start();
  const deps: NodeDeps = { core, config, verifier, engine, handlers: buildHandlers(core, config, verifier, engine), ...overrides };
  const conns: { close(): void }[] = [];
  const grpcServer = createGrpcServer(deps.handlers);
  const port = await new Promise<number>((resolve, reject) =>
    grpcServer.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (e, p) => (e ? reject(e) : resolve(p))),
  );
  const http = createHttpServer({ health: () => ({ ok: true }) });
  await http.listen({ port: 0, host: '127.0.0.1' });
  const httpAddr = http.server.address();
  const httpPort = typeof httpAddr === 'object' && httpAddr ? httpAddr.port : 0;
  return {
    addr: `127.0.0.1:${port}`,
    httpUrl: `http://127.0.0.1:${httpPort}`,
    deps,
    /** Client of the real client's protocol code; without a token it is anonymous. */
    connect(token?: string) {
      const c = connect(`127.0.0.1:${port}`, token ? { token } : {});
      conns.push(c);
      return { ...c, token };
    },
    /** Logs the email in through the login methods. */
    async login(email = 'user@mail.ru') {
      deps.core.allow(email);
      const anon = connect(`127.0.0.1:${port}`);
      conns.push(anon);
      await call(anon.client, 'startEmailLogin', { email, timezone: '' });
      const r = await call(anon.client, 'confirmEmailLogin', { email, code: deps.core.lastCode(email), timezone: '', referralCode: '' });
      const c = this.connect(r.token as string);
      return { client: c.client, token: r.token as string, userId: r.user.id as string };
    },
    async stop() {
      deps.verifier.stop();
      await deps.engine.shutdown();
      for (const c of conns) c.close();
      grpcServer.forceShutdown();
      await http.close();
    },
  };
}

/** Unary call as a promise; rejects with the grpc error. */
export function call(client: any, method: string, request: object): Promise<any> {
  return new Promise((resolve, reject) => {
    client[method](request, (err: Error | null, res: unknown) => (err ? reject(err) : resolve(res)));
  });
}

export interface AudioChunkIn { sessionId: string; data: Buffer; format: string; isLast: boolean; speaker: string; ragEnabled: boolean }

/** Complete AudioChunk (the client's serializer needs every field). */
export function chunk(over: Partial<AudioChunkIn> = {}): AudioChunkIn {
  return { sessionId: '', data: Buffer.alloc(0), format: 'pcm', isLast: false, speaker: 'user', ragEnabled: false, ...over };
}

/** Opens StreamAudio and sends the first chunk made from `first`; more chunks go through stream.write(chunk(...)). */
export function audioStream(client: any, first: Partial<AudioChunkIn>): any {
  const stream = client.streamAudio();
  // remember how the stream ended, so a late reader still sees it
  stream.outcome = new Promise((resolve) => {
    stream.on('error', (e: unknown) => resolve({ error: e }));
    stream.on('end', () => resolve({ error: null }));
  });
  stream.write(chunk(first));
  return stream;
}

/** Resolves to the first error of a stream (after half-closing it); rejects when it ends without one. */
export function firstError(stream: any): Promise<any> {
  stream.on('data', () => {});
  stream.end?.();
  return (stream.outcome as Promise<{ error: unknown }>).then((o) => {
    if (!o.error) throw new Error('stream ended without an error');
    return o.error;
  });
}

/** Reads a stream to the end; text is the joined `content` of the messages, error is null on a normal end. */
export function collect(stream: any): Promise<{ text: string; error: any }> {
  return new Promise((resolve) => {
    let text = '';
    stream.on('data', (m: { content?: string }) => { text += m.content ?? ''; });
    stream.on('end', () => resolve({ text, error: null }));
    stream.on('error', (error: unknown) => resolve({ text, error }));
  });
}

/** A stream the test or the server already closed: writing to it is expected to fail, any other write error is a real one. */
const gone = (st: any): boolean => Boolean(st.destroyed || st.writableEnded || st.writableFinished);

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Resolves when the stream ended; error is null on a normal end. */
export function ended(stream: any): Promise<{ error: any }> {
  stream.on('data', () => {});
  return stream.outcome as Promise<{ error: any }>;
}

let capture: { logger: Logger } | null = null;
/** From now on sessions log into the returned array (one JSON line per entry) at the given level. */
export function captureLogs(level: string): string[] {
  const lines: string[] = [];
  capture = { logger: pino({ level }, { write: (l: string) => { lines.push(l); } }) };
  return lines;
}

const open: { stop(): Promise<void> }[] = [];
/** Stops every node started through session(); call it from afterEach. */
export async function closeSessions(): Promise<void> {
  capture = null;
  await Promise.all(open.splice(0).map((n) => n.stop()));
}

export interface SessionOpts { env?: NodeJS.ProcessEnv; script?: FakeUtterance[]; behaviors?: Record<string, FakeBehavior>; outbox?: boolean }
// outbox: events go through the real event queue to the core instead of the in-memory sink

/** A node on MemoryCore and fake providers, a logged-in user and an open meeting. */
export async function session(opts: SessionOpts = {}) {
  const log = capture?.logger ?? pino({ level: 'silent' });
  const base = testDeps({ log });
  const fakeText = new FakeText();
  fakeText.behaviors = { ...opts.behaviors };
  const text: TextProviders = () => fakeText;
  const core = new MemoryCore();
  const config = loadConfig(opts.env ?? {});
  const outbox = opts.outbox ? new Outbox({ core, config: config.engine, log }) : null;
  const engine = new MeetingEngine({ ...base, core, config: config.engine, speech: new FakeSpeech(opts.script ?? []), text, ...(outbox ? { sink: outbox } : {}) });
  const node = await startNode({ core, config, engine, verifier: createVerifier(core, Date.now, log) });
  open.push({ stop: async () => { await node.stop(); await outbox?.stop(); } });
  const user = await node.login();
  const created = await call(user.client, 'createSession', { title: 'Собес', autoDetectionEnabled: true, resumeSessionId: '' });
  const id = created.id as string;
  const streams = new Map<string, any>();
  const queue: any[] = [];
  const waiters: ((m: any) => void)[] = [];
  const onData = (m: any) => { const w = waiters.shift(); if (w) w(m); else queue.push(m); };
  const s = {
    id, client: user.client, node, engine, fakeText,
    /** Opens a StreamAudio stream for the speaker; its transcripts go to transcripts(). */
    audio(speaker: string) {
      const st = audioStream(user.client, { sessionId: id, speaker, format: 'pcm' });
      st.on('data', onData);
      streams.set(speaker, st);
      return st;
    },
    transcripts() {
      return { next: (): Promise<any> => (queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => waiters.push(r))) };
    },
    /**
     * Sends silence in 100 ms fragments in real time for `sec` seconds. Fake speech is driven by the audio position,
     * so the audio up to the end of the lane's scripted speech is skipped first, in one piece.
     */
    async silence(speaker: string, sec: number) {
      const st = streams.get(speaker) ?? s.audio(speaker);
      const lane = speaker === 'user' ? 'me' : 'them';
      const lead = Math.max(0, ...(opts.script ?? []).filter((u) => u.lane === lane)
        .map((u) => u.atSec + 0.3 * u.text.split(/\s+/).filter(Boolean).length));
      try { st.write(chunk({ sessionId: id, speaker, data: Buffer.alloc(Math.round(lead * 32_000)) })); } catch (e) { if (gone(st)) return; throw e; }
      for (let i = 0; i < Math.round(sec * 10); i++) {
        if (st.destroyed || st.writableEnded) return;
        try { st.write(chunk({ sessionId: id, speaker, data: Buffer.alloc(3200) })); } catch (e) { if (gone(st)) return; throw e; }
        await sleep(100);
      }
    },
    manual(text: string) {
      const st = user.client.sendManualMessage({ sessionId: id, text, ragEnabled: false });
      st.on('error', () => {}); // a destroyed stream reports CANCELLED; collect() adds its own listener
      // grpc-js does not cancel the call on a plain destroy(), the real client leaving does
      const destroy = st.destroy.bind(st);
      st.destroy = (e?: Error) => { st.cancel(); return destroy(e); };
      return st;
    },
  };
  return s;
}
