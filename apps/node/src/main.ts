import * as grpc from '@grpc/grpc-js';
import pino from 'pino';
import { loadConfig } from './config.js';
import { createGrpcServer } from './compat/server.js';
import { createHttpServer } from './compat/http.js';
import { buildHandlers } from './compat/handlers/index.js';
import { createVerifier } from './compat/auth.js';
import { MeetingEngine } from './engine/engine.js';
import { MemoryCore } from './core/memory-core.js';
import type { CoreApi } from '@ia/shared';

const cfg = loadConfig();
const log = pino({ level: cfg.logLevel });

let core: CoreApi;
const coreUrl = process.env.CORE_URL ?? '';
if (coreUrl === 'memory:') {
  const mem = new MemoryCore({ fixedCode: process.env.DEV_FIXED_CODE || undefined });
  for (const e of (process.env.DEV_ALLOW ?? '').split(',')) if (e.trim()) mem.allow(e);
  core = mem;
} else {
  console.error(`CORE_URL="${coreUrl}" is not implemented yet: the HTTP core client arrives in a later task. Use CORE_URL=memory:`);
  process.exit(1);
}

const engine = new MeetingEngine({ core, config: cfg.engine, log });
const grpcServer = createGrpcServer(buildHandlers(core, cfg, createVerifier(core), engine));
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
  await engine.shutdown();
  const force = setTimeout(() => grpcServer.forceShutdown(), 5000);
  await Promise.all([new Promise<void>((r) => grpcServer.tryShutdown(() => r())), http.close()]);
  clearTimeout(force);
  process.exit(0);
}
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
