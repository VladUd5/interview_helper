import path from 'node:path';
import * as grpc from '@grpc/grpc-js';
import type { Logger } from 'pino';
import { CoreError, type CoreApi } from '@ia/shared';
import { HttpCore } from './core/http-core.js';
import { AccountLeases } from './core/account-lease.js';
import { RuntimeUsage } from './core/runtime-usage.js';
import { runtimeBearer } from './core/runtime-authorization.js';
import { accessMode, loadConfig, repoRoot } from './config.js';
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
import type { NexaraKeyPoolSummary } from './providers/nexara-key-pool.js';
import { createOpenRouterBalanceMonitor } from './providers/openrouter-balance.js';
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
  const mode = accessMode(env);
  const commercial = mode === 'commercial';
  const transport = a.core instanceof HttpCore ? a.core : undefined;
  if (commercial && !transport) throw new Error('Commercial Node requires HttpCore');
  const nativeShutdown = new AbortController();
  let checkedAt = -Infinity;
  let modeCheck: Promise<void> | undefined;
  let modeMatches = !transport;
  let versionedCore = false;
  let legacyCore = false;
  function ensureMode(fresh = false): Promise<void> {
    if (!transport) return Promise.resolve();
    if (!fresh && modeMatches && performance.now() - checkedAt < 2_500) return Promise.resolve();
    modeCheck ??= transport.readRuntimeMode(nativeShutdown.signal).then(remote => {
      if (remote) versionedCore = true;
      legacyCore = !versionedCore && remote === undefined && !commercial;
      modeMatches = remote === mode || legacyCore;
      checkedAt = performance.now();
      if (!modeMatches) throw new CoreError('access_denied', 'Режимы работы Node и Core не совпадают');
    }).finally(() => { modeCheck = undefined; });
    return modeCheck;
  }
  const accounts = transport ? new AccountLeases(async (userId, token, signal) => {
    await ensureMode();
    if (signal.aborted) throw new CoreError('unavailable');
    if (!legacyCore) await transport.verifyRuntimeAccount(userId, token, commercial, signal);
  }, nativeShutdown.signal, !commercial) : undefined;
  const currentAccount = () => accounts?.get(runtimeBearer());
  const localPreview = env.REPLIKA_CODEX_BIN?.trim() || env.SPEECH_PROVIDER?.trim() === 'vosk';
  const bindHost = localPreview && env.NODE_ENV !== 'production' ? '127.0.0.1' : '0.0.0.0';
  const tracked = trackCore(a.core);
  const core = tracked.core;
  const cfg = loadConfig(env);
  setErrorLogger(log);
  const speechProvider = env.SPEECH_PROVIDER?.trim() || 'fake';
  const speechConnections = createSpeechConnections(speechProvider === 'deepgram' || speechProvider === 'nexara' ? speechProvider : 'fake');
  if (commercial && speechProvider !== 'deepgram' && speechProvider !== 'nexara') {
    throw new Error('Commercial Node requires a commercial speech provider');
  }
  const runtimeUsage = commercial && transport ? new RuntimeUsage(transport, speechProvider) : undefined;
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
    metrics, runtimeUsage,
    ...(accounts ? { currentAccount } : {}),
    ...(searchDocuments ? { searchDocuments } : {}),
    ...(desktopSearchDocuments ? { desktopSearchDocuments } : {}),
  });
  const probes = commercial ? undefined : startProbes({ core, text: providers.text, config: cfg.engine, log,
    allowInference: env.RUN_PAID_LATENCY_PROBES === '1' });
  const speech = providers.speech as typeof providers.speech & {
    transportProbe?: () => Promise<{ rttMs: number | null; at: number }>;
    keyPoolSummary?: () => NexaraKeyPoolSummary | undefined;
  };
  const stopTransportProbes = commercial ? undefined : startTransportProbes({
    core,
    text: providers.text,
    log,
    ...('transportProbe' in speech && typeof speech.transportProbe === 'function'
      ? { speechProbe: { provider: 'nexara', probe: () => speech.transportProbe!() } }
      : {}),
  });
  const verifier = createVerifier(core, Date.now, log, accounts ? async (userId, token, expiresAt) => {
    if (runtimeBearer() !== token) throw new CoreError('access_denied');
    await accounts.verifyToken(userId, token, expiresAt);
  } : undefined);
  const grpcServer = createGrpcServer(buildHandlers(core, cfg, verifier, engine, log), {
    ...nativeAuthHandlers(core),
    ...nativeMeetingHandlers(engine, verifier),
    ...nativeAudioHandlers(engine, verifier),
    ...nativeSummaryHandlers({ core, runtimeUsage, verifier, text: providers.text, shutdown: nativeShutdown.signal }),
  }, Boolean(transport));
  const openRouterKey = env.PROVIDER_OPENROUTER_KEY?.trim();
  const openrouterBalance = openRouterKey
    ? createOpenRouterBalanceMonitor({
        apiKey: openRouterKey,
        baseUrl: env.PROVIDER_OPENROUTER_URL?.trim() || undefined,
        log,
      })
    : undefined;
  const http = createHttpServer({
    ...(commercial ? { ready: () => ensureMode(true).then(() => true, () => false) } : {}),
    health: () => ({ ok: true, meetings: engine.activeMeetings().length, core: tracked.state(), outbox: outbox.size() }),
    metrics: async () => {
      const nexaraKeys = 'keyPoolSummary' in speech && typeof speech.keyPoolSummary === 'function'
        ? speech.keyPoolSummary()
        : undefined;
      const openrouter = openrouterBalance ? await openrouterBalance.read() : undefined;
      return {
        ...metrics.read({ meetings: engine.activeMeetings().length, lanes: engine.activeLanes(), outbox: outbox.size() }),
        speechConnections: speechConnections.read(),
        ...(nexaraKeys ? { nexaraKeys } : {}),
        ...(openrouter ? { openrouter } : {}),
      };
    },
  });
  let stopping: Promise<void> | null = null;

  return {
    engine, outbox, providers, config: cfg,
    async start(): Promise<{ addr: string; grpcPort: number; httpPort: number }> {
      // Reject a known configuration mismatch. A beta node still starts during Core downtime.
      await ensureMode(true).catch(error => { if (commercial || (error instanceof CoreError && error.code === 'access_denied')) throw error; });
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
        openrouterBalance?.stop();
        probes?.stop();
        await verifier.stop();
        const finishProbes = stopTransportProbes?.();
        await engine.shutdown();
        accounts?.close();
        await runtimeUsage?.stop();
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
