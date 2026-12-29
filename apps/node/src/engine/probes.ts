import type { Logger } from 'pino';
import type { CatalogModelDto, CoreApi } from '@ia/shared';
import type { EngineConfig } from '../config.js';
import type { TextProviders } from '../providers/text.js';

const FIRST_RUN_MS = 60_000;
const PROBE_DEADLINE_MS = 30_000;
const MAX_PARALLEL = 3;

/** Why a probe produced no sample; its own errors carry no user text. */
class ProbeError extends Error {
  constructor(readonly reason: 'timeout' | 'stopped' | 'no_output') { super(reason); }
}

/** Reason code for the log: the module's own errors name themselves, anything else came from the provider. */
const skipReason = (e: unknown): string => (e instanceof ProbeError ? e.reason : 'provider');

/**
 * One tiny request: resolves with the time to the first fragment; the request is aborted right after it.
 * Aborted by the deadline or by `stop`; the wait itself is raced against the abort, so a provider that
 * ignores the signal cannot hold the probe (and its worker slot) past the deadline.
 */
async function probeOne(text: TextProviders, m: CatalogModelDto, stop: AbortSignal): Promise<number> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new ProbeError('timeout')), PROBE_DEADLINE_MS);
  const onStop = (): void => ac.abort(new ProbeError('stopped'));
  if (stop.aborted) onStop(); else stop.addEventListener('abort', onStop, { once: true });
  const aborted = new Promise<never>((_, reject) => {
    const fail = (): void => reject(ac.signal.reason instanceof Error ? ac.signal.reason : new Error('aborted'));
    if (ac.signal.aborted) fail(); else ac.signal.addEventListener('abort', fail, { once: true });
  });
  aborted.catch(() => undefined);
  const started = performance.now();
  let it: AsyncIterator<unknown> | undefined;
  try {
    const stream = text(m.provider).stream({
      model: m.model, reasoning: m.reasoning, system: 'Reply with one word.',
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'ping' }] }], maxTokens: 5, signal: ac.signal,
    });
    const iter = stream[Symbol.asyncIterator]();
    it = iter;
    for (;;) {
      const r = await Promise.race([iter.next(), aborted]);
      if (r.done) throw new ProbeError('no_output');
      if (r.value.type === 'delta' && r.value.text.trim()) return Math.round(performance.now() - started);
    }
  } finally {
    clearTimeout(timer);
    stop.removeEventListener('abort', onStop);
    ac.abort(); // the provider sees the abort before the stream is closed
    void Promise.resolve(it?.return?.()).catch(() => undefined); // not awaited: a stuck stream must not block
  }
}

/** Periodic first-fragment probes; samples go to the core in one batch. */
export function startProbes(a: { core: CoreApi; text: TextProviders; config: Pick<EngineConfig, 'probeIntervalMs'>; log: Logger; allowInference?: boolean }):
  { runOnce(): Promise<void>; stop(): void } {
  const { core, text, log } = a;
  let stopped = false;
  const stopAc = new AbortController();
  let first: NodeJS.Timeout | null = null;
  let every: NodeJS.Timeout | null = null;

  async function runOnce(): Promise<void> {
    if (a.allowInference === false || stopped) return;
    try {
      // The signed-in local CLI is reserved for user-initiated requests, not background traffic.
      const models = (await core.catalog()).filter((m) => m.enabled && m.provider !== 'codex-local'
        && (m.kind === 'text' || m.kind === 'vision'));
      // one probe per provider + model pair; its sample is recorded for every catalog key sharing the pair
      const pairs = new Map<string, CatalogModelDto[]>();
      for (const m of models) {
        const id = `${m.provider}\u0000${m.model}`;
        pairs.set(id, [...(pairs.get(id) ?? []), m]);
      }
      const queue = [...pairs.values()];
      const samples: { model: string; firstTokenMs: number; at: number }[] = [];
      const worker = async (): Promise<void> => {
        for (let group = queue.shift(); group && !stopped; group = queue.shift()) {
          try {
            // the group's first entry supplies `reasoning`: keys sharing a provider+model pair may differ in it
            const firstTokenMs = await probeOne(text, group[0]!, stopAc.signal);
            const at = Date.now();
            for (const m of group) samples.push({ model: m.key, firstTokenMs, at });
          } catch (e) {
            if (stopped) return; // interrupted by stop: no sample, no warning
            for (const m of group) log.warn({ model: m.key, reason: skipReason(e), err: e instanceof Error ? e.constructor.name : typeof e }, 'latency probe skipped');
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, queue.length) }, worker));
      if (samples.length > 0 && !stopped) await core.pushLatency(samples);
    } catch (e) {
      log.warn({ err: e instanceof Error ? e.name : 'error' }, 'latency probes failed');
    }
  }

  if (a.allowInference !== false) {
    first = setTimeout(() => {
      void runOnce();
      every = setInterval(() => void runOnce(), a.config.probeIntervalMs);
      every.unref();
    }, FIRST_RUN_MS);
    first.unref();
  }

  return {
    runOnce,
    stop(): void {
      stopped = true;
      stopAc.abort();
      if (first) clearTimeout(first);
      if (every) clearInterval(every);
    },
  };
}

const TRANSPORT_TEXT_PROVIDERS = new Set(['getapi', 'polza', 'getapi-ru', 'openrouter']);

/** No inference: enabled, allowlisted providers only, globally at most two in flight. */
export function startTransportProbes(a: {
  core: CoreApi;
  text: TextProviders;
  log: Logger;
  speechProbe?: { provider: string; probe: () => Promise<{ rttMs: number | null; at: number }> };
}): () => Promise<void> {
  if (!a.core.pushTransportProbes) return async () => {};
  let stopped = false;
  let work: Promise<void> | undefined;
  const run = (): void => {
    if (stopped || work) return;
    work = (async () => {
      const models = await a.core.catalog();
      const names = [...new Set(models.filter((m) => m.enabled && (m.kind === 'text' || m.kind === 'vision'))
        .map((m) => m.provider).filter((name) => TRANSPORT_TEXT_PROVIDERS.has(name)))];
      const results: import('@ia/shared').TransportProbeSample[] = [];
      const tasks: (() => Promise<void>)[] = names.map((provider) => async () => {
        try {
          const result = await a.text(provider).transportProbe?.();
          if (result) results.push({ provider, ...result });
        } catch { /* No configured provider: no fabricated measurement. */ }
      });
      if (a.speechProbe && models.some((m) => m.enabled && m.kind === 'speech' && m.provider === a.speechProbe!.provider)) {
        const sp = a.speechProbe;
        tasks.push(async () => {
          try {
            const result = await sp.probe();
            if (result) results.push({ provider: sp.provider, ...result });
          } catch {
            results.push({ provider: sp.provider, rttMs: null, at: Date.now() });
          }
        });
      }
      const worker = async () => {
        for (let task = tasks.shift(); task && !stopped; task = tasks.shift()) {
          await task();
        }
      };
      await Promise.all([worker(), worker()]);
      if (!stopped && results.length) await a.core.pushTransportProbes?.(results);
    })().catch(() => {
      if (!stopped) a.log.debug('transport latency probes unavailable');
    }).finally(() => { work = undefined; });
  };
  const first = setTimeout(run, 1_000);
  const timer = setInterval(run, 30_000);
  first.unref();
  timer.unref();
  return async () => { stopped = true; clearTimeout(first); clearInterval(timer); await work; };
}
