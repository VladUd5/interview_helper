import * as grpc from '@grpc/grpc-js';
import { createGrpcServer, type Handlers } from '../src/compat/server.js';
import { createHttpServer } from '../src/compat/http.js';
import { stubHandlers } from '../src/compat/handlers/stubs.js';

/** Dependencies of the node; later tasks extend it (core, engine, providers). */
export type NodeDeps = {
  handlers: Handlers;
};

export async function startNode(overrides: Partial<NodeDeps> = {}) {
  const deps: NodeDeps = { handlers: { ...stubHandlers }, ...overrides };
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
    async stop() {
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
