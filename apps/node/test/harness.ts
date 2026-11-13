import * as grpc from '@grpc/grpc-js';
import { createGrpcServer, type Handlers } from '../src/compat/server.js';
import { createHttpServer } from '../src/compat/http.js';
import { connect } from '@ia/testclient/raw';
import { loadConfig, type NodeConfig } from '../src/config.js';
import { createVerifier, type Verifier } from '../src/compat/auth.js';
import { buildHandlers } from '../src/compat/handlers/index.js';
import { MemoryCore } from '../src/core/memory-core.js';

/** Dependencies of the node; later tasks extend it (core, engine, providers). */
export type NodeDeps = {
  core: MemoryCore;
  config: NodeConfig;
  verifier: Verifier;
  handlers: Handlers;
};

export async function startNode(overrides: Partial<NodeDeps> = {}) {
  const core = overrides.core ?? new MemoryCore();
  const config = overrides.config ?? loadConfig({});
  const verifier = overrides.verifier ?? createVerifier(core);
  const deps: NodeDeps = { core, config, verifier, handlers: buildHandlers(core, config, verifier), ...overrides };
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
