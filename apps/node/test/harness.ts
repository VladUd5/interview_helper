import * as grpc from '@grpc/grpc-js';
import { createGrpcServer, type Handlers } from '../src/compat/server.js';
import { createHttpServer } from '../src/compat/http.js';
import { connect } from '@ia/testclient/raw';
import { loadConfig, type NodeConfig } from '../src/config.js';
import { createVerifier, type Verifier } from '../src/compat/auth.js';
import { buildHandlers } from '../src/compat/handlers/index.js';
import { MemoryCore } from '../src/core/memory-core.js';
import { MeetingEngine } from '../src/engine/engine.js';
import pino from 'pino';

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
  const engine = overrides.engine ?? new MeetingEngine({ core, config: config.engine, log: pino({ level: 'silent' }) });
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
    /** Logs the email in through the login methods; the keys are cached by one authenticated call. */
    async login(email = 'user@mail.ru') {
      deps.core.allow(email);
      const anon = connect(`127.0.0.1:${port}`);
      conns.push(anon);
      await call(anon.client, 'startEmailLogin', { email, timezone: '' });
      const r = await call(anon.client, 'confirmEmailLogin', { email, code: deps.core.lastCode(email), timezone: '', referralCode: '' });
      const c = this.connect(r.token as string);
      await call(c.client, 'getUserInfo', {});
      return { client: c.client, token: r.token as string, userId: r.user.id as string };
    },
    async stop() {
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
