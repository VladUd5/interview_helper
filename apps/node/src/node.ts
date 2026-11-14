import path from 'node:path';
import * as grpc from '@grpc/grpc-js';
import type { Logger } from 'pino';
import type { CoreApi } from '@ia/shared';
import { loadConfig, repoRoot } from './config.js';
import { createGrpcServer } from './compat/server.js';
import { createHttpServer } from './compat/http.js';
import { buildHandlers } from './compat/handlers/index.js';
import { createVerifier } from './compat/auth.js';
import { setErrorLogger } from './compat/errors.js';
import { loadPrompts } from './engine/prompt.js';
import { MeetingEngine } from './engine/engine.js';
import { trackCore } from './core/tracked.js';
import { startProbes } from './engine/probes.js';
import { Outbox } from './engine/outbox.js';
import { FakeSpeech } from './providers/speech-fake.js';
import { createProviders } from './providers/registry.js';

const SERVER_STOP_CAP_MS = 5000;

/** The whole node on top of a core client: providers, event queue, engine, auth and the two servers. */
export function buildNode(a: { core: CoreApi; env: NodeJS.ProcessEnv; log: Logger }) {
  const { env, log } = a;
  const tracked = trackCore(a.core);
  const core = tracked.core;
  const cfg = loadConfig(env);
  setErrorLogger(log);
  const providers = createProviders(env, { config: cfg.engine, log });
  if (providers.speech instanceof FakeSpeech) log.warn('fake speech provider in use');
  const outbox = new Outbox({ core, config: cfg.engine, log });
  const engine = new MeetingEngine({
    core, config: cfg.engine, log, speech: providers.speech, text: providers.text, sink: outbox,
    prompts: loadPrompts(env.PROMPTS_DIR?.trim() || path.resolve(repoRoot(), 'apps/node/prompts')),
  });
  const probes = startProbes({ core, text: providers.text, config: cfg.engine, log });
  const verifier = createVerifier(core, Date.now, log);
  const grpcServer = createGrpcServer(buildHandlers(core, cfg, verifier, engine, log));
  const http = createHttpServer({
    health: () => ({ ok: true, meetings: engine.activeMeetings().length, core: tracked.state(), outbox: outbox.size() }),
  });
  let stopping: Promise<void> | null = null;

  return {
    engine, outbox, providers, config: cfg,
    async start(): Promise<{ addr: string; grpcPort: number; httpPort: number }> {
      await verifier.start();
      const grpcPort = await new Promise<number>((resolve, reject) =>
        grpcServer.bindAsync(`0.0.0.0:${cfg.grpcPort}`, grpc.ServerCredentials.createInsecure(), (e, p) => (e ? reject(e) : resolve(p))));
      await http.listen({ port: cfg.httpPort, host: '0.0.0.0' });
      const address = http.server.address();
      const httpPort = typeof address === 'object' && address ? address.port : cfg.httpPort;
      log.info({ grpcPort, httpPort }, 'node started');
      return { addr: `127.0.0.1:${grpcPort}`, grpcPort, httpPort };
    },
    stop(): Promise<void> {
      return (stopping ??= (async () => {
        probes.stop();
        verifier.stop();
        await engine.shutdown();
        await outbox.stop();
        const force = setTimeout(() => grpcServer.forceShutdown(), SERVER_STOP_CAP_MS);
        try {
          await Promise.all([new Promise<void>((r) => grpcServer.tryShutdown(() => r())), http.close()]);
        } finally { clearTimeout(force); }
      })());
    },
  };
}
