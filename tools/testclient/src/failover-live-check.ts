import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pino, { type Logger } from 'pino';
import { readWavPcm } from './wav.js';
import { NexaraSpeech } from '../../../apps/node/src/providers/speech-nexara.js';
import { DEFAULT_OPENROUTER_STT_MODEL, OpenRouterSpeech } from '../../../apps/node/src/providers/speech-openrouter.js';
import { FallbackSpeechProvider, type PrimarySpeechProvider } from '../../../apps/node/src/providers/speech-fallback.js';
import type { SpeechSignal } from '../../../apps/node/src/providers/speech.js';

const BYTES_PER_100MS = 3200; // 16 kHz, 16-bit mono PCM

export interface FailoverCheckOptions {
  pcm: Buffer;
  openRouterApiKey: string;
  openRouterBaseUrl?: string;
  openRouterModel?: string;
  nexaraUrl?: string;
  fetchImpl?: typeof fetch;
  primary?: PrimarySpeechProvider;
  chunkDelayMs?: number;
  trailingSilenceMs?: number;
  silenceFlushMs?: number;
  timeoutMs?: number;
  log?: Logger;
}

export interface FailoverCheckResult {
  failoverTriggered: boolean;
  failoverMs: number | null;
  totalMs: number;
  model: string;
  transcripts: string[];
  combinedText: string;
  signals: string[];
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

/**
 * Starts a local HTTP server that immediately rejects WebSocket upgrades with 402 Payment Required
 * so real NexaraSpeech exhausts its key pool deterministically and triggers FallbackSpeechProvider.
 */
async function startExhaustedNexaraStub(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(402, { 'Content-Type': 'text/plain' });
    res.end('insufficient_balance');
  });
  server.on('upgrade', (_req, socket) => {
    socket.end('HTTP/1.1 402 Payment Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind local Nexara stub server');
  }
  return {
    url: `ws://127.0.0.1:${addr.port}/v1/transcribe`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export async function runFailoverCheck(opts: FailoverCheckOptions): Promise<FailoverCheckResult> {
  const log = opts.log ?? pino({ level: 'silent' });
  const baseUrl = (opts.openRouterBaseUrl?.trim() || 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
  const model = opts.openRouterModel?.trim() || DEFAULT_OPENROUTER_STT_MODEL;
  const chunkDelayMs = opts.chunkDelayMs ?? 20;
  const trailingSilenceMs = opts.trailingSilenceMs ?? 1200;
  const timeoutMs = opts.timeoutMs ?? 30_000;

  let stub: { url: string; close: () => Promise<void> } | undefined;
  let primary: PrimarySpeechProvider;
  let ownedPrimary = false;

  if (opts.primary) {
    primary = opts.primary;
  } else {
    let nexaraUrl = opts.nexaraUrl?.trim();
    if (!nexaraUrl) {
      stub = await startExhaustedNexaraStub();
      nexaraUrl = stub.url;
    }
    primary = new NexaraSpeech({
      apiKey: 'nx-exhausted-failover-check',
      url: nexaraUrl,
      handshakeTimeoutMs: 2_000,
      maxReconnects: 0,
      billingSyncEnabled: false,
      log,
    });
    ownedPrimary = true;
  }

  const fallback = new OpenRouterSpeech({
    baseUrl,
    apiKey: opts.openRouterApiKey,
    model,
    fetchImpl: opts.fetchImpl,
    ...(opts.silenceFlushMs !== undefined ? { silenceFlushMs: opts.silenceFlushMs } : {}),
    log,
  });

  const provider = new FallbackSpeechProvider({
    primary,
    fallback,
    log,
    fallbackName: 'openrouter',
  });

  const t0 = performance.now();
  let failoverMs: number | null = null;
  let resolveFailover!: () => void;
  const failoverReached = new Promise<void>((resolve) => { resolveFailover = resolve; });

  const transcripts: string[] = [];
  const signals: string[] = [];

  let resolveTurn!: () => void;
  const firstTurnReceived = new Promise<void>((resolve) => { resolveTurn = resolve; });
  let closed = false;

  const stream = provider.open({
    lane: 'them',
    model,
    language: 'ru',
    terms: [],
    onSignal: (signal: SpeechSignal) => {
      const label = signal.kind === 'status'
        ? `status:${signal.state}`
        : signal.kind === 'closed'
          ? `closed:${signal.error ? 'error' : 'ok'}`
          : signal.kind;
      signals.push(label);
      if (signal.kind === 'status' && signal.state === 'reconnecting' && failoverMs === null) {
        failoverMs = Math.round(performance.now() - t0);
        resolveFailover();
      }
      if (signal.kind === 'turn_end' || signal.kind === 'transcript') {
        const text = signal.text.trim();
        if (text && transcripts[transcripts.length - 1] !== text) {
          transcripts.push(text);
          resolveTurn();
        }
      }
      if (signal.kind === 'closed') {
        closed = true;
      }
    },
  });

  try {
    // Trigger failover with a short silent preamble so the real speech audio goes to OpenRouter after switch
    stream.write(Buffer.alloc(BYTES_PER_100MS));
    await Promise.race([failoverReached, sleep(Math.min(5_000, timeoutMs))]);

    // Stream the WAV PCM payload in 100ms chunks
    for (let offset = 0; offset < opts.pcm.length; offset += BYTES_PER_100MS) {
      const chunk = opts.pcm.subarray(offset, Math.min(offset + BYTES_PER_100MS, opts.pcm.length));
      stream.write(chunk);
      await sleep(chunkDelayMs);
    }

    // Trailing silence triggers OpenRouterSpeech silenceFlushMs endpointing
    const silenceChunks = Math.max(1, Math.ceil(trailingSilenceMs / 100));
    for (let i = 0; i < silenceChunks; i += 1) {
      stream.write(Buffer.alloc(BYTES_PER_100MS));
      await sleep(chunkDelayMs);
    }

    // Wait for OpenRouterSpeech to transcribe and emit final turn before closing the stream
    const deadline = performance.now() + timeoutMs;
    while (transcripts.length === 0 && !closed && performance.now() < deadline) {
      await Promise.race([firstTurnReceived, sleep(100)]);
    }

    stream.close();

    return {
      failoverTriggered: failoverMs !== null,
      failoverMs,
      totalMs: Math.round(performance.now() - t0),
      model,
      transcripts,
      combinedText: transcripts.join(' ').trim(),
      signals,
    };
  } finally {
    await fallback.shutdown();
    if (ownedPrimary) {
      await primary.shutdown?.();
    }
    await stub?.close();
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let wavPath = '';
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--wav' && args[i + 1]) {
      wavPath = args[i + 1]!;
      i += 1;
    } else if (!args[i]!.startsWith('-') && !wavPath) {
      wavPath = args[i]!;
    }
  }
  const openRouterApiKey = process.env.PROVIDER_OPENROUTER_KEY?.trim() ?? '';
  if (!wavPath) {
    console.error('Usage: npx tsx tools/testclient/src/failover-live-check.ts --wav path/to/ru.wav');
    process.exitCode = 2;
    return;
  }
  if (!openRouterApiKey) {
    console.error('Missing PROVIDER_OPENROUTER_KEY in environment');
    process.exitCode = 2;
    return;
  }

  const pcm = readWavPcm(wavPath);
  const result = await runFailoverCheck({
    pcm,
    openRouterApiKey,
    openRouterBaseUrl: process.env.PROVIDER_OPENROUTER_URL,
    openRouterModel: process.env.OPENROUTER_STT_MODEL,
  });

  console.log(JSON.stringify({
    wavPath,
    pcmBytes: pcm.length,
    audioSeconds: Math.round((pcm.length / 32_000) * 10) / 10,
    ...result,
  }, null, 2));

  if (!result.failoverTriggered || !result.combinedText) {
    process.exitCode = 1;
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  void main();
}
