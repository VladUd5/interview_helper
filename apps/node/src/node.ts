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
import { startProbes, startTransportProbes } from './engine/probes.js';
import { Outbox } from './engine/outbox.js';
import { FakeSpeech } from './providers/speech-fake.js';
import { createProviders } from './providers/registry.js';
import { createMetrics } from './metrics.js';
import { createSpeechConnections } from './providers/speech-connections.js';
import { createDocumentSearch } from './core/document-search.js';
import { createDesktopDocumentSearch } from './core/desktop-documents.js';
import { nativeAuthHandlers } from './native/auth.js';
import { nativeMeetingHandlers } from './native/meeting.js';
import { nativeAudioHandlers } from './native/audio.js';
import { nativeSummaryHandlers } from './native/summary.js';

const SERVER_STOP_CAP_MS = 5000;

/** The whole node on top of a core client: providers, event queue, engine, auth and the two servers. */
export function buildNode(a: { core: CoreApi; env: NodeJS.ProcessEnv; log: Logger }) {
  const { env, log } = a;
  const localPreview = env.REPLIKA_CODEX_BIN?.trim() || env.SPEECH_PROVIDER?.trim() === 'vosk';
  const bindHost = localPreview && env.NODE_ENV !== 'production' ? '127.0.0.1' : '0.0.0.0';
  const tracked = trackCore(a.core);
  const core = tracked.core;
  const cfg = loadConfig(env);
  setErrorLogger(log);
  const speechProvider = env.SPEECH_PROVIDER?.trim() || 'fake';
  const speechConnections = createSpeechConnections(speechProvider === 'deepgram' || speechProvider === 'nexara' ? speechProvider : 'fake');
  const metrics = createMetrics();
  const providers = createProviders(env, {
    config: cfg.engine,
    log,
    connections: speechConnections,
    onCircuitBreakerTrip: () => metrics.circuitBreakerTrip(),
  });
  if (providers.speech instanceof FakeSpeech) log.warn('fake speech provider in use');
  const searchDocuments = env.DOCUMENT_SEARCH === '1' && env.CORE_URL && /^https?:\/\//.test(env.CORE_URL) && env.NODE_SECRET
    ? createDocumentSearch(env.CORE_URL, env.NODE_SECRET) : undefined;
  const desktopSearchDocuments = env.CORE_URL && /^https?:\/\//.test(env.CORE_URL) && env.NODE_SECRET
    ? createDesktopDocumentSearch(env.CORE_URL, env.NODE_SECRET) : undefined;
  const outbox = new Outbox({ core, config: cfg.engine, log });
  const autoTurns = new Set<string>();
  const sink = {
    push(e: Parameters<Outbox['push']>[0]): void {
      if (e.type === 'request' && e.kind === 'auto') autoTurns.add(e.turnId);
      if (e.type === 'answer') {
        metrics.answer({ outcome: e.outcome, fallbackIndex: e.fallbackIndex });
        if (autoTurns.delete(e.turnId) && e.fallbackIndex === 0 && (e.outcome === 'done' || e.outcome === 'cut')) {
          const prior = [e.marks.pause, e.marks.confirm].filter((at): at is number => at !== undefined && e.marks.request !== undefined && at <= e.marks.request);
          if (e.marks.request !== undefined && prior.length > 0) metrics.overhead(e.marks.request - Math.max(...prior));
        }
      } else if (e.type === 'service') {
        if (e.kind === 'provider_error') metrics.providerError();
        if (e.kind === 'lane_reconnect') metrics.laneReconnect();
      }
      outbox.push(e);
    },
  };
  const engine = new MeetingEngine({
    core, config: cfg.engine, log, speech: providers.speech, text: providers.text, sink,
    prompts: loadPrompts(env.PROMPTS_DIR?.trim() || path.resolve(repoRoot(), 'apps/node/prompts')),
    metrics,
    ...(searchDocuments ? { searchDocuments } : {}),
    ...(desktopSearchDocuments ? { desktopSearchDocuments } : {}),
  });
  const probes = startProbes({ core, text: providers.text, config: cfg.engine, log,
    allowInference: env.RUN_PAID_LATENCY_PROBES === '1' });
  const stopTransportProbes = startTransportProbes({ core, text: providers.text, log });
  const verifier = createVerifier(core, Date.now, log);
  const nativeShutdown = new AbortController();
  const grpcServer = createGrpcServer(buildHandlers(core, cfg, verifier, engine, log), {
    ...nativeAuthHandlers(core),
    ...nativeMeetingHandlers(engine, verifier),
    ...nativeAudioHandlers(engine, verifier),
    ...nativeSummaryHandlers({ core, verifier, text: providers.text, shutdown: nativeShutdown.signal }),
  });
  const http = createHttpServer({
    health: () => ({ ok: true, meetings: engine.activeMeetings().length, core: tracked.state(), outbox: outbox.size() }),
    metrics: () => ({ ...metrics.read({ meetings: engine.activeMeetings().length, lanes: engine.activeLanes(), outbox: outbox.size() }), speechConnections: speechConnections.read() }),
  });
  let stopping: Promise<void> | null = null;

  return {
    engine, outbox, providers, config: cfg,
    async start(): Promise<{ addr: string; grpcPort: number; httpPort: number }> {
      await verifier.start();
      const grpcPort = await new Promise<number>((resolve, reject) =>
        grpcServer.bindAsync(`${bindHost}:${cfg.grpcPort}`, grpc.ServerCredentials.createInsecure(), (e, p) => (e ? reject(e) : resolve(p))));
      await http.listen({ port: cfg.httpPort, host: bindHost });
      const address = http.server.address();
      const httpPort = typeof address === 'object' && address ? address.port : cfg.httpPort;
      log.info({ grpcPort, httpPort }, 'node started');
      return { addr: `127.0.0.1:${grpcPort}`, grpcPort, httpPort };
    },
    stop(): Promise<void> {
      return (stopping ??= (async () => {
        nativeShutdown.abort();
        probes.stop();
        await verifier.stop();
        const finishProbes = stopTransportProbes();
        await engine.shutdown();
        await Promise.all([providers.closeText(), providers.speech.shutdown?.()]);
        await finishProbes;
        metrics.close();
        await outbox.stop();
        const force = setTimeout(() => grpcServer.forceShutdown(), SERVER_STOP_CAP_MS);
        try {
          await Promise.all([new Promise<void>((r) => grpcServer.tryShutdown(() => r())), http.close()]);
        } finally { clearTimeout(force); }
      })());
    },
  };
}
