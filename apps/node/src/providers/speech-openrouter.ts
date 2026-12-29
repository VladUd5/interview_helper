import type { Logger } from 'pino';
import type { SpeechOpen, SpeechProvider, SpeechStream } from './speech.js';

export const DEFAULT_OPENROUTER_STT_MODEL = 'google/gemini-2.5-flash';

const SAMPLE_RATE = 16_000;
const CHANNELS = 1;
const BITS_PER_SAMPLE = 16;
const BYTES_PER_SEC = SAMPLE_RATE * CHANNELS * (BITS_PER_SAMPLE / 8); // 32_000
const DEFAULT_SILENCE_FLUSH_MS = 600;
const DEFAULT_MAX_SEGMENT_MS = 6_000;
const DEFAULT_MIN_SEGMENT_MS = 350;
const DEFAULT_RMS_THRESHOLD = 300;
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const PRE_ROLL_MS = 200;
const MAX_QUEUED_SEGMENTS = 8;

const STT_SYSTEM_PROMPT =
  'Transcribe the spoken audio verbatim in its original language (Russian or English). '
  + 'Preserve technical and IT terms accurately. '
  + 'Output only the spoken text with no commentary, quotes, or timestamps. '
  + 'If there is no intelligible speech, output an empty string.';

export interface OpenRouterSpeechOptions {
  baseUrl: string;
  apiKey: string;
  model?: string;
  log: Logger;
  fetchImpl?: typeof fetch;
  silenceFlushMs?: number;
  maxSegmentMs?: number;
  minSegmentMs?: number;
  rmsThreshold?: number;
  requestTimeoutMs?: number;
}

/** Encodes raw 16 kHz mono 16-bit signed LE PCM into a standard 44-byte header WAV buffer. */
export function encodePcm16Wav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM subchunk size
  header.writeUInt16LE(1, 20); // AudioFormat = 1 (PCM)
  header.writeUInt16LE(CHANNELS, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(BYTES_PER_SEC, 28);
  header.writeUInt16LE(CHANNELS * (BITS_PER_SAMPLE / 8), 32); // BlockAlign
  header.writeUInt16LE(BITS_PER_SAMPLE, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function computeRms16(pcm: Buffer): number {
  const sampleCount = Math.floor(pcm.length / 2);
  if (sampleCount === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const sample = pcm.readInt16LE(i * 2);
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / sampleCount);
}

function extractMessageText(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return '';
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return '';
  const message = (choices[0] as { message?: { content?: unknown } } | undefined)?.message;
  const content = message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'text') {
        const text = (part as { text?: unknown }).text;
        if (typeof text === 'string') parts.push(text);
      }
    }
    return parts.join('').trim();
  }
  return '';
}

export class OpenRouterSpeech implements SpeechProvider {
  readonly authoritativeTurns = true as const;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly log: Logger;
  private readonly fetchImpl: typeof fetch;
  private readonly silenceFlushMs: number;
  private readonly maxSegmentMs: number;
  private readonly minSegmentMs: number;
  private readonly rmsThreshold: number;
  private readonly requestTimeoutMs: number;
  private readonly lifecycle = new AbortController();
  private readonly streams = new Set<OpenRouterSpeechStream>();

  constructor(opts: OpenRouterSpeechOptions) {
    this.baseUrl = opts.baseUrl.trim().replace(/\/+$/, '');
    this.apiKey = opts.apiKey.trim();
    this.model = opts.model?.trim() || DEFAULT_OPENROUTER_STT_MODEL;
    this.log = opts.log;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.silenceFlushMs = opts.silenceFlushMs ?? DEFAULT_SILENCE_FLUSH_MS;
    this.maxSegmentMs = opts.maxSegmentMs ?? DEFAULT_MAX_SEGMENT_MS;
    this.minSegmentMs = opts.minSegmentMs ?? DEFAULT_MIN_SEGMENT_MS;
    this.rmsThreshold = opts.rmsThreshold ?? DEFAULT_RMS_THRESHOLD;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  canOpenLanes(count: number): boolean {
    return Number.isSafeInteger(count) && count >= 0 && Boolean(this.apiKey && this.baseUrl);
  }

  open(o: SpeechOpen): SpeechStream {
    if (!this.apiKey || !this.baseUrl) {
      o.onSignal({ kind: 'status', state: 'unavailable' });
      return { write() {}, close() {} };
    }
    const stream = new OpenRouterSpeechStream(
      {
        baseUrl: this.baseUrl,
        apiKey: this.apiKey,
        model: this.model,
        log: this.log,
        fetchImpl: this.fetchImpl,
        silenceFlushMs: this.silenceFlushMs,
        maxSegmentMs: this.maxSegmentMs,
        minSegmentMs: this.minSegmentMs,
        rmsThreshold: this.rmsThreshold,
        requestTimeoutMs: this.requestTimeoutMs,
        lifecycle: this.lifecycle.signal,
      },
      o,
      () => { this.streams.delete(stream); },
    );
    this.streams.add(stream);
    return stream;
  }

  async shutdown(): Promise<void> {
    this.lifecycle.abort();
    for (const stream of [...this.streams]) {
      stream.close();
    }
  }
}

interface StreamConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  log: Logger;
  fetchImpl: typeof fetch;
  silenceFlushMs: number;
  maxSegmentMs: number;
  minSegmentMs: number;
  rmsThreshold: number;
  requestTimeoutMs: number;
  lifecycle: AbortSignal;
}

interface QueuedSegment {
  pcm: Buffer;
  startSec: number;
  endSec: number;
}

class OpenRouterSpeechStream implements SpeechStream {
  private readonly preRollMaxBytes = Math.round((PRE_ROLL_MS / 1000) * BYTES_PER_SEC);
  private readonly streamAbort = new AbortController();
  private preRoll: Buffer[] = [];
  private preRollBytes = 0;
  private inSpeech = false;
  private segmentChunks: Buffer[] = [];
  private segmentBytes = 0;
  private segmentStartSec = 0;
  private totalBytes = 0;
  private silenceTimer: NodeJS.Timeout | undefined;
  private pendingQueue: QueuedSegment[] = [];
  private draining = false;
  private closed = false;

  constructor(
    private readonly cfg: StreamConfig,
    private readonly o: SpeechOpen,
    private readonly onFinished: () => void,
  ) {
    this.o.onSignal({ kind: 'status', state: 'connected' });
  }

  write(pcm: Buffer): void {
    if (this.closed || pcm.length === 0) return;
    const chunk = Buffer.from(pcm);
    const chunkStartSec = this.totalBytes / BYTES_PER_SEC;
    this.totalBytes += chunk.length;
    const rms = computeRms16(chunk);

    if (rms >= this.cfg.rmsThreshold) {
      this.clearSilenceTimer();
      if (!this.inSpeech) {
        this.inSpeech = true;
        this.segmentStartSec = Math.max(0, chunkStartSec - this.preRollBytes / BYTES_PER_SEC);
        this.segmentChunks = this.preRoll;
        this.segmentBytes = this.preRollBytes;
        this.preRoll = [];
        this.preRollBytes = 0;
      }
      this.segmentChunks.push(chunk);
      this.segmentBytes += chunk.length;
      if ((this.segmentBytes / BYTES_PER_SEC) * 1000 >= this.cfg.maxSegmentMs) {
        this.flushSegment();
      }
      return;
    }

    if (this.inSpeech) {
      this.segmentChunks.push(chunk);
      this.segmentBytes += chunk.length;
      if ((this.segmentBytes / BYTES_PER_SEC) * 1000 >= this.cfg.maxSegmentMs) {
        this.flushSegment();
        return;
      }
      if (!this.silenceTimer) {
        this.silenceTimer = setTimeout(() => {
          this.silenceTimer = undefined;
          this.flushSegment();
        }, this.cfg.silenceFlushMs);
        this.silenceTimer.unref();
      }
      return;
    }

    this.pushPreRoll(chunk);
  }

  close(): void {
    this.finish();
  }

  abort(): void {
    this.finish();
  }

  private pushPreRoll(chunk: Buffer): void {
    this.preRoll.push(chunk);
    this.preRollBytes += chunk.length;
    while (this.preRollBytes > this.preRollMaxBytes && this.preRoll.length > 0) {
      const excess = this.preRollBytes - this.preRollMaxBytes;
      const head = this.preRoll[0]!;
      if (head.length <= excess) {
        this.preRoll.shift();
        this.preRollBytes -= head.length;
      } else {
        this.preRoll[0] = head.subarray(excess);
        this.preRollBytes -= excess;
      }
    }
  }

  private clearSilenceTimer(): void {
    if (this.silenceTimer) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = undefined;
    }
  }

  private flushSegment(): void {
    this.clearSilenceTimer();
    const durationMs = (this.segmentBytes / BYTES_PER_SEC) * 1000;
    const chunks = this.segmentChunks;
    const startSec = this.segmentStartSec;
    const endSec = this.totalBytes / BYTES_PER_SEC;
    this.inSpeech = false;
    this.segmentChunks = [];
    this.segmentBytes = 0;

    if (this.closed || chunks.length === 0 || durationMs < this.cfg.minSegmentMs) return;

    const pcm = Buffer.concat(chunks);
    if (this.pendingQueue.length >= MAX_QUEUED_SEGMENTS) {
      this.pendingQueue.shift();
    }
    this.pendingQueue.push({ pcm, startSec, endSec });
    void this.processQueue();
  }

  private async processQueue(): Promise<void> {
    if (this.draining || this.closed) return;
    this.draining = true;
    try {
      while (!this.closed && this.pendingQueue.length > 0) {
        const item = this.pendingQueue.shift()!;
        const fatalError = await this.transcribeSegment(item);
        if (fatalError && !this.closed) {
          this.o.onSignal({ kind: 'status', state: 'unavailable' });
          this.finish(fatalError);
          break;
        }
      }
    } finally {
      this.draining = false;
    }
  }

  private async transcribeSegment(item: QueuedSegment): Promise<Error | undefined> {
    const wavBase64 = encodePcm16Wav(item.pcm).toString('base64');
    const signal = AbortSignal.any([
      this.cfg.lifecycle,
      this.streamAbort.signal,
      AbortSignal.timeout(this.cfg.requestTimeoutMs),
    ]);
    try {
      const res = await this.cfg.fetchImpl(`${this.cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.cfg.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: this.cfg.model,
          temperature: 0,
          stream: false,
          reasoning: { effort: 'none' },
          messages: [
            { role: 'system', content: STT_SYSTEM_PROMPT },
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Transcribe this audio verbatim.' },
                { type: 'input_audio', input_audio: { data: wavBase64, format: 'wav' } },
              ],
            },
          ],
        }),
        signal,
      });

      if (res.status === 401 || res.status === 402 || res.status === 403) {
        this.cfg.log.warn({ status: res.status }, 'openrouter stt rejected request');
        return new Error(`OpenRouter STT rejected (HTTP ${res.status})`);
      }
      if (!res.ok) {
        this.cfg.log.warn({ status: res.status }, 'openrouter stt transient failure');
        return undefined;
      }

      const payload: unknown = await res.json();
      if (this.closed) return undefined;
      const text = extractMessageText(payload);
      if (text) {
        this.o.onSignal({ kind: 'transcript', text, startSec: item.startSec, endSec: item.endSec });
        this.o.onSignal({ kind: 'turn_end', text, startSec: item.startSec, endSec: item.endSec });
      }
      return undefined;
    } catch (error) {
      if (!this.closed && !this.cfg.lifecycle.aborted) {
        this.cfg.log.warn(
          { err: error instanceof Error ? error.message : String(error) },
          'openrouter stt request failed',
        );
      }
      return undefined;
    }
  }

  private finish(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.clearSilenceTimer();
    this.pendingQueue = [];
    this.segmentChunks = [];
    this.segmentBytes = 0;
    this.preRoll = [];
    this.preRollBytes = 0;
    this.streamAbort.abort();
    this.onFinished();
    this.o.onSignal(error ? { kind: 'closed', error } : { kind: 'closed' });
  }
}
