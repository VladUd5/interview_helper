import { mkdir, open, readFile, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pino from 'pino';
import { parseArgs } from 'node:util';
import { fixtures, summarize, score, estimateTextTokens, speechSeconds, transcribeSample, answerSample, type Sample } from './model-benchmark.js';
import { readInventory } from './providers/model-discovery.js';
import { OpenAiText } from './providers/text-openai.js';
import { BenchmarkBudget, liveLimits } from './providers/benchmark-budget.js';
import { NexaraSpeech } from './providers/speech-nexara.js';
import { isRubRoute, RUB_ROUTES, resolveRubRoute } from './providers/rub-routes.js';
import { repoRoot } from './config.js';

const log = pino({ level: 'silent' });
const env = process.env;
const outputDir = resolve(repoRoot(), 'artifacts/model-benchmarks');
type Price = { currency: 'RUB'; unit: 'per-million-tokens'; input: number; output: number; minimum: number }
  | { currency: 'RUB'; unit: 'per-second'; audio: number; minimum: number };

function num(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error('Invalid numeric benchmark option');
  return n;
}

const positive = (n: number) => Number.isFinite(n) && n > 0;
function price(table: Record<string, Price>, route: string, unit: Price['unit']) {
  const found = table[route];
  if (!found || found.currency !== 'RUB' || found.unit !== unit || !Number.isFinite(found.minimum) || found.minimum < 0
    || (found.unit === 'per-million-tokens' && (!positive(found.input) || !positive(found.output)))
    || (found.unit === 'per-second' && !positive(found.audio))) throw new Error('No valid current RUB price for an allowed route');
  return found;
}

async function main() {
  const { values: options } = parseArgs({ options: {
    offline: { type: 'boolean' }, live: { type: 'boolean' }, seed: { type: 'string' }, samples: { type: 'string' },
    route: { type: 'string', multiple: true }, mode: { type: 'string' }, concurrency: { type: 'string' },
    'stt-only': { type: 'boolean' }, prices: { type: 'string' },
  } });
  if (options.offline && options.live) throw new Error('Choose offline or live');
  if (options.mode !== undefined && options.mode !== 'cold' && options.mode !== 'warm' && options.mode !== 'both') {
    throw new Error('Choose cold, warm, or both');
  }
  const set = await fixtures(num(options.seed, 20261207, 0, 0xffff_ffff));
  const repeat = num(options.samples, 1, 1, 100);
  const concurrency = num(options.concurrency, 1, 1, 4);
  const modes: Sample['mode'][] = options.mode === 'cold' || options.mode === 'warm' ? [options.mode] : ['cold', 'warm'];
  const samples: Sample[] = [];
  let billing: ReturnType<BenchmarkBudget['summary']> | null = null;
  let blocker: string | null = null;
  if (!options.live) {
    for (const mode of modes) for (const fixture of set) for (let i = 0; i < repeat; i++) {
      const answer = fixture.concepts.map((alternatives) => alternatives[0]!).join(' ');
      samples.push({ route: 'offline-fixture', mode, fixture: fixture.id, language: fixture.language,
        ...score(fixture, fixture.question, answer) });
    }
  } else {
    const budget = new BenchmarkBudget(liveLimits(env));
    if (!options.prices || !env.NEXARA_API_KEY?.trim()) throw new Error('Current price file and Nexara credential are required');
    if (env.NEXARA_DELAY_MS !== undefined && env.NEXARA_DELAY_MS !== '80') throw new Error('Nexara delay is fixed at 80 ms');
    const prices = JSON.parse(await readFile(resolve(options.prices), 'utf8')) as
      { measuredAt: string; prices: Record<string, Price> };
    const elapsed = Date.now() - Date.parse(prices.measuredAt);
    if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > 7 * 24 * 3600_000) {
      throw new Error('Price evidence must be dated within the past seven days');
    }
    const stt = price(prices.prices, 'nexara-realtime', 'per-second');
    if (stt.unit !== 'per-second') throw new Error('Invalid audio price');
    const inventory = await readInventory();
    const routes = (options['stt-only'] ? [] : options.route ?? []).map((key) => {
      const [provider, identity, extra] = key.split(':');
      if (extra !== undefined || !provider || !isRubRoute(provider) || !identity || !Object.hasOwn(inventory.text, identity)) {
        throw new Error('Route is not in the model allowlist');
      }
      const id = inventory.text[identity]![provider];
      const routeEnv = RUB_ROUTES[provider].env;
      const apiKey = env[`PROVIDER_${routeEnv}_KEY`]?.trim();
      if (!id || !apiKey) throw new Error('Allowed route mapping or credential missing');
      const tariff = price(prices.prices, key, 'per-million-tokens');
      if (tariff.unit !== 'per-million-tokens') throw new Error('Invalid text price');
      const baseUrl = resolveRubRoute(provider, env[`PROVIDER_${routeEnv}_URL`]?.trim(), true);
      return { key, id, tariff, make: () => new OpenAiText({ baseUrl, apiKey, log, reasoning: provider === 'getapi' }) };
    });
    if (!options['stt-only'] && !routes.length) throw new Error('Select an allowlisted --route provider:identity or --stt-only');
    const taskRoutes = routes.length ? routes : [null];
    const contenders = taskRoutes.flatMap((route) => modes.flatMap((mode) => Array.from({ length: repeat },
      () => set.map((fixture) => ({ route, mode, fixture }))).flat()));
    const speechCap = num(env.NEXARA_MAX_STREAMS, 2, 1, 8);
    if (concurrency > speechCap) throw new Error('Requested concurrency exceeds the configured Nexara stream cap');
    await mkdir(outputDir, { recursive: true, mode: 0o700 });
    const lockPath = resolve(outputDir, '.live.lock');
    const lock = await open(lockPath, 'wx', 0o600).catch(() => { throw new Error('Another live benchmark holds the local lock'); });
    const warm = new Map<string, { provider: OpenAiText; ready: Promise<void> }>();
    const speech = new NexaraSpeech({ apiKey: env.NEXARA_API_KEY.trim(), log, maxReconnects: 0,
      maxStreams: speechCap });
    try {
      const worker = async () => {
        for (let job = contenders.shift(); job && !blocker; job = contenders.shift()) {
          const { route, fixture, mode } = job;
          const name = route?.key ?? 'nexara-realtime';
          const base = { route: name, mode, fixture: fixture.id, language: fixture.language };
          const seconds = speechSeconds(fixture.pcm);
          let sttReservation: ReturnType<BenchmarkBudget['reserve']>;
          try {
            sttReservation = budget.reserve({ requests: 1, audioSeconds: seconds,
              rub: stt.minimum + stt.audio * Math.ceil(seconds) });
          } catch { blocker = 'Budget exhausted before next speech request'; break; }
          let read: Awaited<ReturnType<typeof transcribeSample>>;
          try {
            read = await transcribeSample(speech, fixture.pcm);
            sttReservation.finish(read.billedMs === undefined ? undefined : stt.minimum + stt.audio * Math.ceil(read.billedMs / 1000));
          } catch { samples.push({ ...base, error: 'speech-failed' }); continue; }
          finally { sttReservation.finish(); }
          const { text: transcript, speechEndClock, billedMs: _providerBilling, ...speechMetrics } = read;
          if (!route) {
            const { correctness: _unavailable, ...quality } = score(fixture, transcript, '');
            samples.push({ ...base, ...speechMetrics, ...quality });
            continue;
          }
          const ceiling = estimateTextTokens(transcript);
          const cost = (input: number, output: number) => route.tariff.minimum +
            (input * route.tariff.input + output * route.tariff.output) / 1_000_000;
          let reservation: ReturnType<BenchmarkBudget['reserve']>;
          try { reservation = budget.reserve({ requests: 1, audioSeconds: 0, rub: cost(ceiling.input, ceiling.output) }); }
          catch { blocker = 'Budget exhausted before next text request'; break; }
          let provider: OpenAiText;
          if (mode === 'warm') {
            let pooled = warm.get(route.key);
            if (!pooled) {
              provider = route.make();
              pooled = { provider, ready: provider.warm() };
              warm.set(route.key, pooled);
            }
            provider = pooled.provider;
            await pooled.ready;
          } else provider = route.make();
          try {
            const { text, usage, ...measurements } = await answerSample(provider, route.id, transcript, speechEndClock);
            reservation.finish(usage ? cost(usage.in, usage.out) : undefined);
            samples.push({ ...base, ...speechMetrics, ...measurements, ...score(fixture, transcript, text) });
          } catch { samples.push({ ...base, ...speechMetrics, error: 'text-failed' }); }
          finally { reservation.finish(); if (mode === 'cold') await provider.close(); }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, contenders.length) }, worker));
      billing = budget.summary();
    } finally {
      try { await Promise.all([speech.shutdown(), ...[...warm.values()].map(({ provider }) => provider.close())]); }
      finally { await lock.close(); await unlink(lockPath); }
    }
  }
  const summarized = summarize(samples).map((row) => {
    const successCount = row.n - row.errors;
    const exploratory = successCount < 30;
    const qToAnswer = row.metrics.answerAfterQuestionMs;
    const sloStatus = !options.live || !qToAnswer || qToAnswer.n === 0
      ? 'not_measured'
      : exploratory
        ? 'exploratory'
        : (qToAnswer.p50 !== null && qToAnswer.p50 <= 1500 && qToAnswer.p95 !== null && qToAnswer.p95 <= 3000)
          ? 'met'
          : 'unmet';
    return {
      ...row,
      totalAttempts: row.n,
      successCount,
      failureCount: row.errors,
      successRate: row.n > 0 ? Number((successCount / row.n).toFixed(4)) : 0,
      exploratory,
      sloTargets: {
        answerAfterQuestionMs: { p50Ms: 1500, p95Ms: 3000, status: sloStatus },
      },
    };
  });
  const report = {
    source: options.live ? 'live-benchmark' : 'offline-fixture',
    measuredAt: new Date().toISOString(),
    timingBoundary: options.live
      ? 'benchmark-process PCM dispatch → STT (including close drain) → first visible LLM content; not desktop'
      : 'no latency simulated',
    metricBoundaries: {
      providerRttMs: 'local monotonic WebSocket ping/pong or HTTP /models round-trip',
      firstWordMs: 'local monotonic PCM dispatch → first nonempty STT transcript',
      stableMs: 'local monotonic speech end → authoritative turn.end (CLI includes close drain)',
      ttftMs: 'local monotonic LLM request dispatch → first nonempty visible content token (reasoning-only tokens excluded)',
      answerAfterQuestionMs: 'local monotonic question speech end → first nonempty visible LLM content token',
      configuredSpeechDelayMs: 'protocol parameter delay_ms=80, never treated as measured latency',
    },
    speechDelayMs: 80,
    configuredSpeechDelayMs: 80,
    configuredDelayIsMeasuredLatency: false,
    reasoningTokensCountedAsVisible: false,
    fixtureProvenance: 'Synthetic eSpeak NG speech; no human recordings. Not representative of natural accents.',
    externalInvoiceCap: false,
    blocker,
    billing,
    samples,
    aggregate: summarized,
  };
  const headings = 'Group | Success / Total | Failures | TTFT p50/p95 (ms) | Q→Answer p50/p95 (ms) | STT first word / stable p50 (ms) | WER p50 | Notes';
  const md = [
    '# Model benchmark',
    '',
    `Measured at: ${report.measuredAt}. Source: ${report.source}.`,
    `Timing boundary: ${report.timingBoundary}.`,
    `Configured speech delay: 80 ms (protocol parameter, not measured latency). Reasoning-only tokens are never counted as visible answer.`,
    `Fixtures: ${report.fixtureProvenance}`,
    '',
    headings,
    '--- | ---: | ---: | --- | --- | --- | ---: | ---',
    ...report.aggregate.map((row) => [
      row.group,
      `${row.successCount} / ${row.totalAttempts}`,
      row.failureCount,
      `${row.metrics.ttftMs?.p50 ?? '—'} / ${row.metrics.ttftMs?.p95 ?? '—'}`,
      `${row.metrics.answerAfterQuestionMs?.p50 ?? '—'} / ${row.metrics.answerAfterQuestionMs?.p95 ?? '—'}`,
      `${row.metrics.firstWordMs?.p50 ?? '—'} / ${row.metrics.stableMs?.p50 ?? '—'}`,
      row.metrics.wer?.p50 ?? '—',
      row.exploratory ? 'exploratory (N < 30)' : `SLO: ${row.sloTargets.answerAfterQuestionMs.status}`,
    ].join(' | ')),
    '',
    'See JSON for full metric counts, latency boundaries, failure fractions, and RUB estimates. External billing may differ.',
    '',
  ].join('\n');
  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  const name = report.measuredAt.replace(/[:.]/g, '-') + '-' + process.pid;
  await writeFile(resolve(outputDir, name + '.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  await writeFile(resolve(outputDir, name + '.md'), md, { mode: 0o600 });
  console.log(md);
  console.log(`Reports: artifacts/model-benchmarks/${name}.{json,md}`);
  if (blocker || samples.some((sample) => sample.error)) process.exitCode = 1;
}
try { await main(); } catch (error) {
  // Only locally generated validation errors are useful; do not print file contents or provider errors.
  const message = error instanceof Error && /^([A-Z][a-zA-Z -]{5,100})([.;:]?[a-zA-Z ,/-]{0,50})$/.test(error.message)
    ? error.message : 'Benchmark could not run; check arguments, credentials and price file';
  console.error(message);
  process.exitCode = 1;
}
