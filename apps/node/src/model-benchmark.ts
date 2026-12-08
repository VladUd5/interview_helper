import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { repoRoot } from './config.js';
import type { TextProvider } from './providers/text.js';
import type { SpeechProvider } from './providers/speech.js';

const fixtureRoot = resolve(repoRoot(), 'apps/node/test/fixtures/model-benchmark');
const audioBytesPerSecond = 32_000;
const frameBytes = 2_560;
const tailBytes = 40 * frameBytes;
const maxOutput = 384;
const system = 'Answer this technical question concisely in the language of the question. Answer directly.';

interface Fixture {
  id: string; language: string; question: string; terms: string[]; concepts: string[][];
}
export interface Sample {
  route: string; mode: 'cold' | 'warm'; fixture: string; language: string; error?: string;
  firstWordMs?: number; stableMs?: number; ttftMs?: number; answerAfterQuestionMs?: number;
  completionMs?: number; charsPerSecond?: number; wer?: number; termRecall?: number; correctness?: number;
}
const measures = [
  'firstWordMs', 'stableMs', 'ttftMs', 'answerAfterQuestionMs', 'completionMs', 'charsPerSecond',
  'wer', 'termRecall', 'correctness',
] as const;

const words = (s: string) => s.toLowerCase().replaceAll('ё', 'е').match(/[\p{L}\p{N}]+/gu) ?? [];
const plain = (s: string) => s.replace(/\{(?:en|ru)\}/g, '');
export function wordErrorRate(reference: string, transcript: string): number {
  const expected = words(reference);
  const actual = words(transcript);
  let last = actual.map((_, i) => i + 1);
  last.unshift(0);
  for (const [i, ref] of expected.entries()) {
    const current = [i + 1];
    for (const [j, word] of actual.entries()) {
      current.push(Math.min(last[j + 1]! + 1, current[j]! + 1, last[j]! + Number(word !== ref)));
    }
    last = current;
  }
  return last.at(-1)! / Math.max(1, expected.length);
}
export function termRecall(terms: string[], transcript: string): number {
  const recognized = ` ${words(transcript).join(' ')} `;
  return terms.filter((term) => recognized.includes(` ${words(term).join(' ')} `)).length / Math.max(1, terms.length);
}
function correctness(concepts: string[][], text: string): number {
  const normalized = words(text).join(' ');
  return concepts.filter((alternatives) => alternatives.some((concept) => normalized.includes(concept))).length / Math.max(1, concepts.length);
}

export function percentiles(samples: number[]) {
  const sorted = samples.filter((value) => Number.isFinite(value) && value >= 0).sort((a, b) => a - b);
  return { n: sorted.length, p50: sorted[Math.ceil(sorted.length * 0.50) - 1] ?? null,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1] ?? null, exploratory: sorted.length < 30 };
}

function pcmWav(bytes: Buffer): Buffer {
  if (bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 16) !== 'WAVEfmt '
    || bytes.readUInt32LE(16) !== 16 || bytes.readUInt16LE(20) !== 1 || bytes.readUInt16LE(22) !== 1
    || bytes.readUInt32LE(24) !== 16000 || bytes.readUInt16LE(34) !== 16 || bytes.toString('ascii', 36, 40) !== 'data'
    || bytes.readUInt32LE(40) !== bytes.length - 44 || bytes.length % 2 !== 0 || bytes.length > audioBytesPerSecond * 12) {
    throw new Error('Invalid benchmark PCM16 fixture');
  }
  return bytes.subarray(44);
}

export async function fixtures(seed: number) {
  const manifest = JSON.parse(await readFile(resolve(fixtureRoot, 'fixtures.json'), 'utf8')) as Fixture[];
  let state = seed >>> 0;
  for (let i = manifest.length - 1; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    [manifest[i], manifest[j]] = [manifest[j]!, manifest[i]!];
  }
  return Promise.all(manifest.map(async (entry) => ({ ...entry, question: plain(entry.question),
    pcm: pcmWav(await readFile(resolve(fixtureRoot, entry.id + '.wav'))) })));
}

export function speechSeconds(pcm: Buffer): number {
  return Math.ceil((pcm.length + tailBytes) / frameBytes) * frameBytes / audioBytesPerSecond;
}

export async function transcribeSample(provider: SpeechProvider, pcm: Buffer) {
  const durationMs = pcm.length / audioBytesPerSecond * 1000;
  const audio = Buffer.alloc(speechSeconds(pcm) * audioBytesPerSecond);
  pcm.copy(audio);
  let began: number | undefined;
  let first: number | undefined;
  let finalAt: number | undefined;
  let finalOffset: number | undefined;
  let text = '';
  let failed = false;
  let billedMs: number | undefined;
  let settled!: () => void;
  let ready!: () => void;
  const connected = new Promise<void>((resolve) => { ready = resolve; });
  const ended = new Promise<void>((resolve) => { settled = resolve; });
  const abort = new AbortController();
  const stream = provider.open({ lane: 'them', model: 'nexara-realtime', language: '', terms: [],
    onSignal: (event) => {
      if (event.kind === 'status' && event.state === 'connected') ready();
      if (event.kind === 'status' && event.state === 'unavailable') { failed = true; ready(); }
      if (event.kind === 'transcript' && began !== undefined && event.text.trim()) first ??= performance.now() - began;
      if (event.kind === 'turn_end' && event.text.trim()) {
        finalAt = performance.now();
        finalOffset = event.endSec;
        text += (text ? ' ' : '') + event.text.trim();
      }
      if (event.kind === 'closed') {
        billedMs = event.billedMs;
        failed ||= Boolean(event.error);
        ready(); settled();
      }
    },
  });
  const deadline = setTimeout(() => abort.abort(), 18_000);
  const wait = (ms: number) => sleep(Math.max(0, ms), undefined, { signal: abort.signal });
  async function requireEvent(event: Promise<void>, ms: number, error: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([event, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(error)), ms);
      })]);
    } finally { clearTimeout(timer); }
  }
  try {
    await requireEvent(connected, 8_000, 'speech-readiness-timeout');
    if (failed) throw new Error('speech-unavailable');
    began = performance.now();
    for (let i = 0; i < audio.length; i += frameBytes) {
      if (i > 0) await wait(i / audioBytesPerSecond * 1000 - (performance.now() - began));
      stream.write(audio.subarray(i, i + frameBytes));
      if (finalOffset !== undefined && finalOffset * 1000 >= durationMs - 400
        && performance.now() >= began + durationMs) break;
      if (failed) throw new Error('speech-failed');
    }
    stream.close();
    await requireEvent(ended, 3_000, 'speech-drain-timeout');
    if (failed || !text || finalAt === undefined) throw new Error('speech-no-final-transcript');
    const speechEndClock = began + durationMs;
    return { text, billedMs, firstWordMs: first,
      stableMs: finalAt >= speechEndClock ? finalAt - speechEndClock : undefined, speechEndClock };
  } finally {
    stream.close();
    clearTimeout(deadline);
    abort.abort();
  }
}

export function estimateTextTokens(question: string) {
  return { input: Buffer.byteLength(system + question) + 512, output: maxOutput };
}

export async function answerSample(provider: TextProvider, id: string, question: string, speechEndClock?: number) {
  const start = performance.now();
  let first: number | undefined;
  let text = '';
  let usage: { in: number; out: number } | undefined;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 25_000);
  try {
    for await (const event of provider.stream({ model: id, reasoning: 'off', system, maxTokens: maxOutput,
      messages: [{ role: 'user', parts: [{ type: 'text', text: question }] }], signal: deadline.signal })) {
      if (event.type === 'usage') { usage = { in: event.in, out: event.out }; continue; }
      if (first === undefined && !event.text.trim()) continue;
      first ??= performance.now();
      text += event.text;
    }
  } finally {
    clearTimeout(timer);
    deadline.abort();
  }
  if (first === undefined) throw new Error('text-no-visible-answer');
  const end = performance.now();
  return { text, usage, ttftMs: first - start, completionMs: end - start,
    charsPerSecond: end - first >= 1 ? Array.from(text).length * 1000 / (end - first) : undefined,
    answerAfterQuestionMs: speechEndClock === undefined ? undefined : first - speechEndClock };
}

export function score(fixture: Fixture, transcript: string, answer: string) {
  return { wer: wordErrorRate(fixture.question, transcript), termRecall: termRecall(fixture.terms, transcript),
    correctness: correctness(fixture.concepts, answer) };
}

export function summarize(samples: Sample[]) {
  const groups = new Map<string, Sample[]>();
  for (const sample of samples) {
    const key = `${sample.route} / ${sample.mode} / ${sample.language}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(sample);
  }
  return [...groups].map(([group, rows]) => ({ group, n: rows.length, errors: rows.filter((row) => row.error).length,
    metrics: Object.fromEntries(measures.map((metric) => [metric, percentiles(rows.flatMap((row) => {
      const value = row[metric];
      return !row.error && value !== undefined ? [value] : [];
    }))])) }));
}
