import * as grpc from '@grpc/grpc-js';
import pino from 'pino';
import { loadConfig } from './config.js';
import { createGrpcServer } from './compat/server.js';
import { createHttpServer } from './compat/http.js';
import { stubHandlers } from './compat/handlers/stubs.js';

const cfg = loadConfig();
const log = pino({ level: cfg.logLevel });

const grpcServer = createGrpcServer({ ...stubHandlers });
const http = createHttpServer({ health: () => ({ ok: true }) });

await new Promise<void>((resolve, reject) =>
  grpcServer.bindAsync(`0.0.0.0:${cfg.grpcPort}`, grpc.ServerCredentials.createInsecure(), (e) => (e ? reject(e) : resolve())),
);
await http.listen({ port: cfg.httpPort, host: '0.0.0.0' });
log.info({ grpcPort: cfg.grpcPort, httpPort: cfg.httpPort }, 'node started');

let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => grpcServer.forceShutdown(), 5000);
  await Promise.all([new Promise<void>((r) => grpcServer.tryShutdown(() => r())), http.close()]);
  clearTimeout(force);
  process.exit(0);
}
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
