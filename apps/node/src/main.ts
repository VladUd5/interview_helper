import { fileURLToPath } from 'node:url';
import * as grpc from '@grpc/grpc-js';
import pino from 'pino';
import { coreStartupError, loadConfig } from './config.js';
import { createGrpcServer } from './compat/server.js';
import { createHttpServer } from './compat/http.js';
import { buildHandlers } from './compat/handlers/index.js';
import { createVerifier } from './compat/auth.js';
import { setErrorLogger } from './compat/errors.js';
import { loadPrompts } from './engine/prompt.js';
import { MeetingEngine } from './engine/engine.js';
import { Outbox } from './engine/outbox.js';
import { createProviders } from './providers/registry.js';
import { MemoryCore } from './core/memory-core.js';
import { HttpCore } from './core/http-core.js';
import type { CoreApi } from '@ia/shared';

const startupError = coreStartupError();
if (startupError) {
  console.error(startupError);
  process.exit(1);
}
const cfg = loadConfig();
const log = pino({ level: cfg.logLevel });
setErrorLogger(log);

let core: CoreApi;
const coreUrl = process.env.CORE_URL ?? '';
if (coreUrl === 'memory:') {
  const devCodes = !process.env.DEV_FIXED_CODE && process.env.NODE_ENV !== 'production';
  const mem = new MemoryCore({
    fixedCode: process.env.DEV_FIXED_CODE || undefined,
    // the only place where a login code is logged: local development with the in-memory core, never in production
    ...(devCodes ? { onCode: (email: string, code: string) => log.info({ email, code }, 'dev login code') } : {}),
  });
  for (const e of (process.env.DEV_ALLOW ?? '').split(',')) if (e.trim()) mem.allow(e);
  core = mem;
} else if (/^https?:\/\//.test(coreUrl)) {
  core = new HttpCore({ url: coreUrl, secret: process.env.NODE_SECRET ?? '' });
} else {
  console.error(`CORE_URL="${coreUrl}" is not supported. Use CORE_URL=http://host:port or CORE_URL=memory:`);
  process.exit(1);
}

const providers = createProviders(process.env);
const outbox = new Outbox({ core, config: cfg.engine, log });
const engine = new MeetingEngine({
  core, config: cfg.engine, log,
  speech: providers.speech, text: providers.text,
  sink: outbox,
  prompts: loadPrompts(process.env.PROMPTS_DIR ?? fileURLToPath(new URL('../prompts', import.meta.url))),
});
const verifier = createVerifier(core, Date.now, log);
await verifier.start();
const grpcServer = createGrpcServer(buildHandlers(core, cfg, verifier, engine, log));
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
  verifier.stop();
  await engine.shutdown();
  await outbox.stop();
  const force = setTimeout(() => grpcServer.forceShutdown(), 5000);
  await Promise.all([new Promise<void>((r) => grpcServer.tryShutdown(() => r())), http.close()]);
  clearTimeout(force);
  process.exit(0);
}
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
