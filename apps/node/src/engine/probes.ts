import type { Logger } from 'pino';
import type { CatalogModelDto, CoreApi } from '@ia/shared';
import type { EngineConfig } from '../config.js';
import type { TextProviders } from '../providers/text.js';

const FIRST_RUN_MS = 60_000;
const PROBE_DEADLINE_MS = 30_000;
const MAX_PARALLEL = 3;

/** One tiny request: resolves with the time to the first fragment; the request is aborted right after it. */
async function probeOne(text: TextProviders, m: CatalogModelDto): Promise<number> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), PROBE_DEADLINE_MS);
  const started = Date.now();
  try {
    const stream = text(m.provider).stream({
      model: m.model, reasoning: m.reasoning, system: 'Reply with one word.',
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'ping' }] }], maxTokens: 5, signal: ac.signal,
    });
    for await (const ev of stream) {
      if (ev.type === 'delta') {
        const ms = Date.now() - started;
        ac.abort(); // before the stream is closed, so the provider sees the abort
        return ms;
      }
      if (ac.signal.aborted) break;
    }
    throw new Error(ac.signal.aborted ? 'timeout' : 'no output');
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
}

/** Periodic first-fragment probes of every enabled text and vision model; samples go to the core in one batch. */
export function startProbes(a: { core: CoreApi; text: TextProviders; config: Pick<EngineConfig, 'probeIntervalMs'>; log: Logger }):
  { runOnce(): Promise<void>; stop(): void } {
  const { core, text, log } = a;
  let stopped = false;
  let first: NodeJS.Timeout | null = null;
  let every: NodeJS.Timeout | null = null;

  async function runOnce(): Promise<void> {
    try {
      const models = (await core.catalog()).filter((m) => m.enabled && (m.kind === 'text' || m.kind === 'vision'));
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
            const firstTokenMs = await probeOne(text, group[0]!);
            const at = Date.now();
            for (const m of group) samples.push({ model: m.key, firstTokenMs, at });
          } catch (e) {
            for (const m of group) log.warn({ model: m.key, err: e instanceof Error ? e.name : 'error' }, 'latency probe skipped');
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, queue.length) }, worker));
      if (samples.length > 0 && !stopped) await core.pushLatency(samples);
    } catch (e) {
      log.warn({ err: e instanceof Error ? e.name : 'error' }, 'latency probes failed');
    }
  }

  first = setTimeout(() => {
    void runOnce();
    every = setInterval(() => void runOnce(), a.config.probeIntervalMs);
    every.unref();
  }, FIRST_RUN_MS);
  first.unref();

  return {
    runOnce,
    stop(): void {
      stopped = true;
      if (first) clearTimeout(first);
      if (every) clearInterval(every);
    },
  };
}
