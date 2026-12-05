import fs from 'node:fs/promises';
import { TestClient } from '../../testclient/src/client.js';

const CHUNK_BYTES = 3_200;
const CHUNK_MS = 100;
const METRICS_INTERVAL_MS = 10_000;
const REQUEST_TIMEOUT_MS = 10_000;
const DELIVERY_TIMEOUT_MS = 15_000;

export interface NodeMetrics {
  meetings: number;
  lanes: number;
  audioChunksIn: number;
  audioBytesDropped: number;
  eventLoopDelayP99Ms: number;
  heapUsedMb: number;
  rssMb: number;
  outbox: number;
  overheadMs: { p50: number; p95: number } | null;
}

export interface LoadSample { elapsedSec: number; metrics: NodeMetrics }
export interface LoadResult {
  passed: boolean;
  meetings: number;
  seconds: number;
  fragmentsSent: number;
  fragmentsReceived: number;
  samples: LoadSample[];
  criteria: { name: string; passed: boolean | null; detail: string }[];
}

interface LoadOptions {
  addr: string;
  metrics: string;
  meetings: number;
  seconds?: number;
  minutes?: number;
  code: string;
  secure?: boolean;
  out?: string;
  log?: (line: string) => void;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function readMetrics(url: string): Promise<NodeMetrics> {
  const response = await fetch(new URL('/metrics', url), { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`/metrics вернул HTTP ${response.status}`);
  return await response.json() as NodeMetrics;
}

async function waitForAudioDelivery(url: string, minimumChunks: number): Promise<NodeMetrics> {
  const deadline = Date.now() + DELIVERY_TIMEOUT_MS;
  let latest = await readMetrics(url);
  while (latest.audioChunksIn < minimumChunks && Date.now() < deadline) {
    await sleep(Math.min(100, deadline - Date.now()));
    latest = await readMetrics(url);
  }
  return latest;
}

function markdown(result: LoadResult, options: LoadOptions): string {
  const criteria = result.criteria.map((c) => `| ${c.name} | ${c.passed === null ? 'не применим' : c.passed ? 'пройден' : 'не пройден'} | ${c.detail} |`).join('\n');
  const perMinute = new Map<number, LoadSample>();
  for (const sample of result.samples) perMinute.set(Math.floor(sample.elapsedSec / 60), sample);
  const rows = [...perMinute].map(([minute, { metrics: m }]) =>
    `| ${minute} | ${m.meetings} | ${m.lanes} | ${m.audioChunksIn} | ${m.audioBytesDropped} | ${m.eventLoopDelayP99Ms.toFixed(2)} | ${m.heapUsedMb.toFixed(2)} | ${m.rssMb.toFixed(2)} | ${m.outbox} | ${m.overheadMs?.p50.toFixed(2) ?? '—'} | ${m.overheadMs?.p95.toFixed(2) ?? '—'} |`,
  ).join('\n');
  return [
    '# Отчёт нагрузочного прогона', '',
    `- Адрес узла: \`${options.addr}\``, `- Адрес метрик: \`${options.metrics}\``,
    `- Встреч: ${result.meetings}`, `- Длительность: ${result.seconds} с`,
    `- Отправлено фрагментов: ${result.fragmentsSent}`, `- Получено узлом фрагментов: ${result.fragmentsReceived}`,
    `- Итог: **${result.passed ? 'пройден' : 'не пройден'}**`, '',
    '| Критерий | Результат | Детали |', '|---|---|---|', criteria, '',
    '| Минута прогона (последний замер минуты) | Встречи | Дорожки | Фрагменты всего | Отброшено байт | Event loop p99, мс | Heap, МБ | RSS, МБ | Outbox | Overhead p50, мс | Overhead p95, мс |',
    '|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|', rows, '',
  ].join('\n');
}

/** Runs real-time silence traffic through the public TestClient protocol. */
export async function runLoad(options: LoadOptions): Promise<LoadResult> {
  const seconds = options.seconds ?? (options.minutes ?? 30) * 60;
  if (!Number.isFinite(seconds) || seconds <= 0 || !Number.isInteger(options.meetings) || options.meetings <= 0) {
    throw new Error('meetings и seconds должны быть положительными числами');
  }
  const log = options.log ?? (() => undefined);
  const clients: TestClient[] = [];
  const actors: { client: TestClient; id: string; audio: ReturnType<TestClient['openAudio']>; pending: Set<Promise<void>>; errors: number; announcements: number }[] = [];
  const samples: LoadSample[] = [];
  let fragmentsSent = 0;
  let started = 0;
  let before: NodeMetrics;
  let after: NodeMetrics | undefined;

  try {
    const setup = await Promise.allSettled(Array.from({ length: options.meetings }, async (_, index) => {
      const email = `load${index + 1}@test.local`;
      const client = new TestClient({ addr: options.addr, secure: options.secure });
      clients.push(client);
      await client.login(email, options.code);
      const id = await client.createSession(`Load test ${index + 1}`, true);
      const actor = { client, id, audio: client.openAudio(id), pending: new Set<Promise<void>>(), errors: 0, announcements: 0 };
      actor.audio.onTranscript((transcript: { text?: string; autoAiTriggered?: boolean }) => {
        if (!transcript.autoAiTriggered) return;
        actor.announcements++;
        const p = client.respondToTrigger(id, transcript.text ?? '').then((answer) => {
          if (!answer.text || answer.error) actor.errors++;
        }, () => { actor.errors++; }).finally(() => actor.pending.delete(p));
        actor.pending.add(p);
      });
      actors.push(actor);
    }));
    const setupFailure = setup.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
    if (setupFailure) throw setupFailure.reason;
    before = await readMetrics(options.metrics);
    started = Date.now();
    const endAt = started + seconds * 1000;
    const sender = async (actor: typeof actors[number], lane: 'me' | 'them'): Promise<void> => {
      while (Date.now() < endAt) {
        actor.audio.write(lane, Buffer.alloc(CHUNK_BYTES));
        fragmentsSent++;
        const remaining = endAt - Date.now();
        if (remaining > 0) await sleep(Math.min(CHUNK_MS, remaining));
      }
    };
    const traffic = actors.flatMap((actor) => [sender(actor, 'me'), sender(actor, 'them')]);
    let pollError: unknown;
    const poller = (async () => {
      while (Date.now() < endAt) {
        await sleep(Math.min(METRICS_INTERVAL_MS, Math.max(0, endAt - Date.now())));
        if (Date.now() >= endAt) break;
        try { samples.push({ elapsedSec: (Date.now() - started) / 1000, metrics: await readMetrics(options.metrics) }); }
        catch (error) { pollError = error; break; }
      }
    })();
    await Promise.all(traffic);
    await poller;
    if (pollError) throw pollError;
    await Promise.all(actors.map((actor) => actor.audio.flush()));
    await Promise.all(actors.map((actor) => actor.audio.finish()));
    // Closing each server response stream establishes that all final transcripts have been delivered.
    await Promise.all(actors.flatMap((actor) => [...actor.pending]));
    after = await waitForAudioDelivery(options.metrics, before.audioChunksIn + fragmentsSent);
    samples.push({ elapsedSec: (Date.now() - started) / 1000, metrics: after });

    const fragmentsReceived = after.audioChunksIn - before.audioChunksIn;
    const dropped = after.audioBytesDropped - before.audioBytesDropped;
    const maxLoop = Math.max(...samples.map((s) => s.metrics.eventLoopDelayP99Ms));
    const allAnswers = actors.reduce((n, actor) => n + actor.errors, 0);
    const announcements = actors.reduce((n, actor) => n + actor.announcements, 0);
    const overhead = after.overheadMs?.p95;
    const fifthMinute = samples.filter((s) => s.elapsedSec >= 300 && s.elapsedSec < 360).at(-1)?.metrics;
    const memoryApplicable = seconds >= 360;
    const memoryRatio = memoryApplicable && fifthMinute ? after.heapUsedMb / fifthMinute.heapUsedMb : null;
    const criteria = [
      { name: 'Отправленные фрагменты совпадают с полученными, звук не отброшен', passed: fragmentsReceived === fragmentsSent && dropped === 0,
        detail: `отправлено ${fragmentsSent}, принято ${fragmentsReceived}, отброшено ${dropped} байт` },
      { name: 'Event loop p99 < 50 мс во всех замерах', passed: maxLoop < 50, detail: `максимум ${maxLoop.toFixed(2)} мс` },
      { name: 'Overhead p95 < 50 мс в последнем замере', passed: overhead !== undefined && overhead < 50,
        detail: overhead === undefined ? 'значение не измерено' : `${overhead.toFixed(2)} мс` },
      { name: 'Heap в конце не более чем на 20% выше пятой минуты',
        passed: !memoryApplicable ? null : memoryRatio !== null && memoryRatio <= 1.2,
        detail: !memoryApplicable ? 'не применим: прогон короче 6 минут' : memoryRatio === null ? 'нет замера пятой минуты' : `${(memoryRatio * 100).toFixed(1)}% от пятой минуты` },
      { name: 'Каждое объявление получило непустой ответ без ошибки', passed: announcements > 0 && allAnswers === 0,
        detail: announcements === 0 ? 'объявлений не получено' : allAnswers === 0 ? `${announcements} ответов, пустых и ошибочных нет` : `${allAnswers} из ${announcements} объявлений завершились ошибкой или пустым ответом` },
    ];
    const result: LoadResult = { passed: criteria.every((c) => c.passed !== false), meetings: options.meetings, seconds,
      fragmentsSent, fragmentsReceived, samples, criteria };
    log(markdown(result, options));
    if (options.out) await fs.writeFile(options.out, markdown(result, options), 'utf8');
    return result;
  } finally {
    for (const actor of actors) actor.audio.end();
    await Promise.allSettled(actors.map((actor) => actor.client.complete()));
    for (const client of clients) client.close();
  }
}
