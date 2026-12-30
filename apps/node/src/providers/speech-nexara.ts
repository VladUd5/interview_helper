import WebSocket from 'ws';
import type { Logger } from 'pino';
import type { SpeechOpen, SpeechProvider, SpeechSignal, SpeechStream } from './speech.js';
import type { SpeechConnectionRecorder, SpeechConnectionsRecorder } from './speech-connections.js';
import { NexaraKeyPool, type NexaraKeyLease, type NexaraKeyPoolSummary } from './nexara-key-pool.js';

const DEFAULT_URL = 'wss://streaming.nexara.ru/v1/transcribe';
const SAMPLE_RATE = 16_000;
const BYTES_PER_SEC = SAMPLE_RATE * 2;
const FRAME_BYTES = Math.round(BYTES_PER_SEC * 0.08); // transport frame; distinct from model delay
const BUFFER_BYTES = BYTES_PER_SEC * 5;
const KEEPALIVE_MS = 10_000;
const DRAIN_TIMEOUT_MS = 2_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const RECONNECT_DELAYS_MS = [500, 1000, 2000] as const;
const KEY_FAILOVER_DELAY_MS = 50;
const MAX_SOCKET_BUFFERED_BYTES = 1024 * 1024;
const RETRY_RESET_AFTER_MS = 30_000;
const DISPATCH_WINDOW = 100;
const validOffset = (value: number | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;
const PING_TIMEOUT_MS = 3_000;
const KEY_FATAL_EVENT_CODES = new Set([
  'insufficient_balance',
  'payment_required',
  'unauthorized',
  'invalid_api_key',
  'forbidden',
  'account_disabled',
  'billing_exhausted',
]);
const KEY_RATE_LIMIT_EVENT_CODES = new Set([
  'concurrent_session_limit',
  'rate_limit_exceeded',
  'too_many_requests',
]);

interface NexaraWord {
  start?: number; end?: number;
  speaker?: string | number | null; speaker_id?: string | number | null;
}
interface NexaraEvent {
  type?: string; code?: string; model?: string; delay_ms?: number; text?: string;
  words?: NexaraWord[]; turn?: number; start?: number; end?: number; confidence?: number | null;
  speaker?: string | number | null; speaker_id?: string | number | null;
}

function normalizeSpeakerId(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

function extractNexaraSpeaker(event: NexaraEvent, words: NexaraWord[]): string | undefined {
  const top = normalizeSpeakerId(event.speaker) ?? normalizeSpeakerId(event.speaker_id);
  if (top !== undefined) return top;
  if (words.length === 0) return undefined;
  const counts = new Map<string, number>();
  let best: string | undefined;
  let bestCount = 0;
  for (const w of words) {
    const spk = normalizeSpeakerId(w?.speaker) ?? normalizeSpeakerId(w?.speaker_id);
    if (spk === undefined) continue;
    const next = (counts.get(spk) ?? 0) + 1;
    counts.set(spk, next);
    if (next > bestCount) {
      best = spk;
      bestCount = next;
    }
  }
  return best;
}

/** Realtime Nexara adapter. Delay and audio format are protocol invariants, never configurable. */
export class NexaraSpeech implements SpeechProvider {
  readonly authoritativeTurns = true as const;
  private readonly pool: NexaraKeyPool;
  private readonly streams = new Set<NexaraStream>();
  private readonly lifecycle = new AbortController();

  constructor(private readonly a: {
    apiKey?: string;
    apiKeys?: readonly string[];
    keysFile?: string;
    keyCooldownMs?: number;
    stateFile?: string;
    defaultBudgetMinutes?: number;
    realtimeRatePerSec?: number;
    minRemainingRub?: number;
    billingSyncEnabled?: boolean;
    billingSyncIntervalMs?: number;
    billingBaseUrl?: string;
    fetchImpl?: typeof fetch;
    log: Logger;
    /** Constructor-only transport override for local WebSocket contract tests. */
    url?: string;
    handshakeTimeoutMs?: number;
    maxReconnects?: number;
    maxStreams?: number;
    connections?: SpeechConnectionsRecorder;
  }) {
    if (a.maxStreams !== undefined && (!Number.isSafeInteger(a.maxStreams) || a.maxStreams < 1 || a.maxStreams > 8)) {
      throw new RangeError('maxStreams must be an integer from 1 to 8');
    }
    this.pool = new NexaraKeyPool({
      apiKey: a.apiKey,
      apiKeys: a.apiKeys,
      keysFile: a.keysFile,
      maxStreamsPerKey: a.maxStreams ?? 8,
      cooldownMs: a.keyCooldownMs,
      stateFile: a.stateFile,
      defaultBudgetMinutes: a.defaultBudgetMinutes,
      realtimeRatePerSec: a.realtimeRatePerSec,
      minRemainingRub: a.minRemainingRub,
      billingSyncEnabled: a.billingSyncEnabled,
      billingSyncIntervalMs: a.billingSyncIntervalMs,
      billingBaseUrl: a.billingBaseUrl,
      fetchImpl: a.fetchImpl,
      log: a.log,
    });
  }

  get capacity(): { active: number; max: number; available: number } {
    return this.pool.capacity;
  }

  keyPoolSummary(): NexaraKeyPoolSummary {
    return this.pool.summary();
  }

  canOpenLanes(count: number): boolean {
    return this.pool.canOpenLanes(count);
  }

  /** Atomically reserves both independent lanes (`me` and `them`) or fails without leaking a single stream. */
  openPair(first: SpeechOpen, second: SpeechOpen): [SpeechStream, SpeechStream] {
    if (this.pool.hasKeys() && !this.pool.canOpenLanes(2)) {
      throw new Error('Nexara stream capacity is exhausted: 2 independent lanes are required');
    }
    const streamA = this.open(first);
    try {
      const streamB = this.open(second);
      return [streamA, streamB];
    } catch (error) {
      streamA.close();
      throw error;
    }
  }

  open(o: SpeechOpen): SpeechStream {
    if (!this.pool.hasKeys()) {
      o.onSignal({ kind: 'status', state: 'unavailable' });
      return { write() {}, close() {} };
    }
    const lease = this.pool.acquire();
    if (!lease) throw new Error('Nexara stream capacity is exhausted');
    let stream: NexaraStream | undefined;
    try {
      stream = new NexaraStream(this.a, o, this.pool, lease, () => {
        if (stream) this.streams.delete(stream);
      });
      this.streams.add(stream);
      return stream;
    }
    catch (error) { lease.release(); throw error; }
  }

  async transportProbe(): Promise<{ rttMs: number | null; at: number }> {
    if (this.lifecycle.signal.aborted) return { rttMs: null, at: Date.now() };
    const start = performance.now();
    try {
      const probeUrl = new URL(this.a.url ?? DEFAULT_URL);
      if (probeUrl.protocol === 'wss:') probeUrl.protocol = 'https:';
      else if (probeUrl.protocol === 'ws:') probeUrl.protocol = 'http:';
      const res = await fetch(probeUrl, {
        method: 'HEAD',
        signal: AbortSignal.any([this.lifecycle.signal, AbortSignal.timeout(5_000)]),
      });
      if (res.status < 500) {
        return { rttMs: Math.round(performance.now() - start), at: Date.now() };
      }
      return { rttMs: null, at: Date.now() };
    } catch {
      return { rttMs: null, at: Date.now() };
    }
  }

  async shutdown(): Promise<void> {
    this.lifecycle.abort();
    this.pool.shutdown();
    await Promise.all([...this.streams].map((stream) => stream.shutdown()));
  }
}

class NexaraStream implements SpeechStream {
  private ws!: WebSocket;
  private connection: SpeechConnectionRecorder | undefined;
  private queue: Buffer[] = [];
  private queuedBytes = 0;
  private partial = Buffer.alloc(0);
  private ready = false;
  private closing = false;
  private done = false;
  private generation = 0;
  private retryAttempts = 0;
  private readonly maxReconnects: number;
  private lastAudioAt = Date.now();
  private sessionStartedAt = 0;
  private sentAudioBytes = 0;
  private leaseSentBytes = 0;
  private confirmedAudioBytes = 0;
  private lastCompletedTurn = -1;
  private lastTurnSignature: string | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private keepalive: NodeJS.Timeout;
  private drainTimer: NodeJS.Timeout | undefined;
  private readinessTimer: NodeJS.Timeout | undefined;
  private pingTimer: NodeJS.Timeout | undefined;
  private pingPayload: Buffer | undefined;
  private pingSentAt = 0;
  private pingSequence = 0;
  private billedMs: number | undefined;
  private readonly donePromise: Promise<void>;
  private resolveDone!: () => void;
  private readonly currentTurn = new Map<number, { start: number; end: number; speaker?: string }>();
  private readonly provisionallyEndedTurns = new Set<number>();
  private readonly dispatch: { endBytes: number; at: number }[] = [];
  private readonly speechOnsets = new Map<number, number>();
  private lease: NexaraKeyLease | undefined;
  private readonly failedKeys = new Set<string>();

  constructor(
    private readonly a: ConstructorParameters<typeof NexaraSpeech>[0],
    private readonly o: SpeechOpen,
    private readonly pool: NexaraKeyPool,
    initialLease: NexaraKeyLease,
    private readonly onFinished: () => void,
  ) {
    this.lease = initialLease;
    this.donePromise = new Promise<void>((resolve) => { this.resolveDone = resolve; });
    if (a.maxReconnects !== undefined && (!Number.isSafeInteger(a.maxReconnects) || a.maxReconnects < 0 || a.maxReconnects > RECONNECT_DELAYS_MS.length)) {
      throw new RangeError('maxReconnects must be between zero and three');
    }
    this.maxReconnects = a.maxReconnects ?? RECONNECT_DELAYS_MS.length;
    this.emitStatus('connecting');
    this.connect();
    this.keepalive = setInterval(() => this.sendKeepalive(), KEEPALIVE_MS);
    this.keepalive.unref();
  }

  write(pcm: Buffer): void {
    if (this.closing || this.done || pcm.length === 0) return;
    this.lastAudioAt = Date.now();
    if (!this.ready) this.enqueue(Buffer.from(pcm));
    else this.queueFrame(pcm);
  }

  close(): void {
    if (this.closing || this.done) return;
    this.closing = true;
    clearInterval(this.keepalive);
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.readinessTimer);
    this.clearPing();
    if (!this.ready || this.ws.readyState !== WebSocket.OPEN) {
      if (this.ws.readyState === WebSocket.CONNECTING) this.ws.terminate();
      else this.ws.close();
      this.finish();
      return;
    }
    this.flushPartial();
    const ws = this.ws;
    ws.send(JSON.stringify({ type: 'input_audio.end' }), (error) => {
      if (error && !this.done) { this.finish(new Error('Nexara audio drain failed')); ws.terminate(); }
    });
    this.drainTimer = setTimeout(() => {
      if (!this.done) { this.finish(new Error('Nexara audio drain timed out')); ws.terminate(); }
    }, DRAIN_TIMEOUT_MS);
    this.drainTimer.unref();
  }

  abort(): void { this.finish(); }

  shutdown(): Promise<void> { this.close(); return this.donePromise; }

  private connect(): void {
    if (this.done || this.closing || !this.lease) return;
    const generation = ++this.generation;
    this.connection = this.a.connections?.connection();
    const url = new URL(this.a.url ?? DEFAULT_URL);
    url.search = new URLSearchParams({
      encoding: 'pcm_s16le', sample_rate: String(SAMPLE_RATE), channels: '1',
      diarize: this.o.diarize ? 'true' : 'false', turn_detection: 'smart', delay_ms: '80',
    }).toString();
    const ws = new WebSocket(url, {
      headers: { Authorization: `Bearer ${this.lease.key}` },
      handshakeTimeout: this.a.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS,
      maxPayload: 1024 * 1024,
    });
    this.ws = ws;
    ws.on('open', () => {
      if (generation !== this.generation) return;
      this.connection?.opened();
      this.readinessTimer = setTimeout(() => {
        this.socketFailure(generation, new Error('Nexara session readiness timed out'), undefined);
      }, this.a.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS);
      this.readinessTimer.unref();
    });
    ws.on('unexpected-response', (_request, response) => {
      const status = response.statusCode;
      response.destroy();
      this.socketFailure(generation, new Error('Nexara handshake rejected'), undefined, status);
    });
    ws.on('message', (data, isBinary) => { if (generation === this.generation && !isBinary) this.onMessage(data.toString(), generation); });
    ws.on('pong', (data) => { if (generation === this.generation) this.onPong(data); });
    ws.on('error', (error) => {
      if (this.closing && !this.done && generation === this.generation) { this.finish(this.safeError(error)); return; }
      this.socketFailure(generation, this.safeError(error), undefined);
    });
    ws.on('close', (code) => {
      if (this.closing && !this.done && generation === this.generation) { this.finish(); return; }
      this.socketFailure(generation, new Error(`Nexara connection closed (${code})`), code);
    });
  }

  private enqueue(pcm: Buffer): void {
    this.queue.push(pcm);
    this.queuedBytes += pcm.length;
    let dropped = 0;
    while (this.queuedBytes > BUFFER_BYTES && this.queue.length > 0) {
      const excess = this.queuedBytes - BUFFER_BYTES;
      const head = this.queue[0]!;
      if (head.length <= excess) { this.queue.shift(); this.queuedBytes -= head.length; dropped += head.length; }
      else { this.queue[0] = head.subarray(excess); this.queuedBytes -= excess; dropped += excess; }
    }
    if (dropped > 0) {
      this.emitStatus(this.retryAttempts > 0 || this.failedKeys.size > 0 ? 'reconnecting' : 'connecting', undefined, dropped);
    }
  }

  private queueFrame(pcm: Buffer): void {
    const combined = this.partial.length === 0 ? pcm : Buffer.concat([this.partial, pcm]);
    let offset = 0;
    while (combined.length - offset >= FRAME_BYTES) {
      this.sendAudio(combined.subarray(offset, offset + FRAME_BYTES));
      offset += FRAME_BYTES;
    }
    this.partial = Buffer.from(combined.subarray(offset));
  }

  private flushPartial(): void {
    if (this.partial.length > 0) { this.sendAudio(this.partial); this.partial = Buffer.alloc(0); }
  }

  private sendAudio(pcm: Buffer): void {
    if (this.ws.readyState !== WebSocket.OPEN || this.done) return;
    const ws = this.ws;
    const generation = this.generation;
    const connection = this.connection;
    if (ws.bufferedAmount + pcm.length > MAX_SOCKET_BUFFERED_BYTES) {
      this.socketFailure(generation, new Error('Nexara transport backpressure limit exceeded'), 4009, undefined, pcm.length);
      return;
    }
    this.sentAudioBytes += pcm.length;
    this.leaseSentBytes += pcm.length;
    this.dispatch.push({ endBytes: this.sentAudioBytes, at: performance.now() });
    if (this.dispatch.length > DISPATCH_WINDOW) this.dispatch.shift();
    ws.send(pcm, { binary: true }, (error) => {
      if (generation !== this.generation || this.done) return;
      if (error) { this.socketFailure(generation, new Error('Nexara audio send failed'), undefined); return; }
      connection?.audioSent(pcm.length);
    });
  }

  private onMessage(raw: string, generation: number): void {
    if (this.done || generation !== this.generation) return;
    let event: NexaraEvent;
    try { event = JSON.parse(raw) as NexaraEvent; }
    catch { this.terminalFailure(new Error('Nexara protocol error (invalid JSON)')); return; }
    if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
      this.terminalFailure(new Error('Nexara protocol error (invalid event)'));
      return;
    }
    if (event.type === 'session.created') {
      if (this.ready) return;
      if (event.model !== 'nexara-realtime' || event.delay_ms !== 80) {
        this.terminalFailure(new Error('Nexara protocol error (unexpected session profile)'));
        return;
      }
      clearTimeout(this.readinessTimer);
      this.ready = true;
      this.failedKeys.clear();
      this.sessionStartedAt = performance.now();
      this.sentAudioBytes = 0;
      this.confirmedAudioBytes = 0;
      this.lastCompletedTurn = -1;
      this.lastTurnSignature = undefined;
      this.currentTurn.clear();
      this.provisionallyEndedTurns.clear();
      this.speechOnsets.clear();
      this.dispatch.length = 0;
      this.emitStatus('connected');
      const queued = this.queue;
      this.queue = [];
      this.queuedBytes = 0;
      for (const chunk of queued) this.queueFrame(chunk);
      return;
    }
    if (!this.ready && event.type !== 'error') return;
    if (event.type === 'transcript') {
      const text = typeof event.text === 'string' ? event.text : '';
      const words = Array.isArray(event.words) ? event.words : [];
      if (text.length > 0) {
        const start = validOffset(words[0]?.start) ? words[0]!.start! : 0;
        const end = validOffset(words.at(-1)?.end) ? words.at(-1)!.end! : start;
        const turn = event.turn;
        if (typeof turn === 'number' && turn <= this.lastCompletedTurn) return;
        const speaker = extractNexaraSpeaker(event, words);
        const onset = typeof turn === 'number' ? this.speechOnsets.get(turn) : undefined;
        if (typeof turn === 'number') {
          const prior = this.currentTurn.get(turn);
          const mergedSpeaker = speaker ?? prior?.speaker;
          this.currentTurn.set(turn, {
            start: prior?.start ?? start,
            end,
            ...(mergedSpeaker !== undefined ? { speaker: mergedSpeaker } : {}),
          });
          if (this.currentTurn.size > 32) this.currentTurn.delete(this.currentTurn.keys().next().value!);
          this.speechOnsets.delete(turn);
        }
        this.confirmedAudioBytes = Math.max(this.confirmedAudioBytes, Math.floor(end * BYTES_PER_SEC / 1000));
        this.o.onSignal({ kind: 'transcript', text, startSec: start / 1000, endSec: end / 1000,
          ...(speaker !== undefined ? { speaker } : {}),
          ...(onset !== undefined && text.trim() ? { firstWordMs: performance.now() - onset } : {}) });
      }
      return;
    }
    if (event.type === 'speech.ended') {
      if (typeof event.turn === 'number') {
        this.provisionallyEndedTurns.add(event.turn);
        if (this.provisionallyEndedTurns.size > 32) this.provisionallyEndedTurns.delete(this.provisionallyEndedTurns.values().next().value!);
      }
      this.o.onSignal({ kind: 'speech_ended', endSec: validOffset(event.end) ? event.end / 1000 : 0, ...(event.turn !== undefined ? { turn: event.turn } : {}) });
      return;
    }
    if (event.type === 'speech.started') {
      if (typeof event.turn !== 'number' || event.turn <= this.lastCompletedTurn) return;
      if (this.provisionallyEndedTurns.delete(event.turn)) {
        this.o.onSignal({ kind: 'speech_resumed', turn: event.turn, startSec: validOffset(event.start) ? event.start / 1000 : 0 });
        return;
      }
      if (!validOffset(event.start) || this.speechOnsets.has(event.turn) || this.currentTurn.has(event.turn)) return;
      const offset = event.start * BYTES_PER_SEC / 1000;
      const oldest = this.dispatch[0];
      if (!oldest || (this.dispatch.length === DISPATCH_WINDOW && offset < oldest.endBytes - FRAME_BYTES)) return;
      const frame = this.dispatch.find(({ endBytes }) => endBytes > offset);
      if (!frame) return;
      this.speechOnsets.set(event.turn, frame.at);
      if (this.speechOnsets.size > 32) this.speechOnsets.delete(this.speechOnsets.keys().next().value!);
      return;
    }
    if (event.type === 'turn.end') {
      if (event.turn !== undefined && event.turn <= this.lastCompletedTurn) return;
      const words = Array.isArray(event.words) ? event.words : [];
      const tracked = event.turn === undefined ? undefined : this.currentTurn.get(event.turn);
      const start = [words[0]?.start, event.start, tracked?.start].find(validOffset) ?? 0;
      const end = [words.at(-1)?.end, event.end, tracked?.end].find(validOffset) ?? start;
      const text = typeof event.text === 'string' ? event.text : '';
      const speaker = extractNexaraSpeaker(event, words) ?? tracked?.speaker;
      const signature = `${start}:${end}:${text.trim()}`;
      if (event.turn === undefined && signature === this.lastTurnSignature) return;
      this.lastTurnSignature = signature;
      this.confirmedAudioBytes = Math.max(this.confirmedAudioBytes, Math.floor(end * BYTES_PER_SEC / 1000));
      this.o.onSignal({ kind: 'turn_end', text, startSec: start / 1000, endSec: end / 1000,
        ...(event.turn !== undefined ? { turn: event.turn } : {}),
        ...(speaker !== undefined ? { speaker } : {}),
        ...(typeof event.confidence === 'number' && Number.isFinite(event.confidence) ? { confidence: event.confidence } : {}) });
      if (event.turn !== undefined) {
        this.lastCompletedTurn = event.turn;
        this.currentTurn.delete(event.turn);
        this.provisionallyEndedTurns.delete(event.turn);
        this.speechOnsets.delete(event.turn);
      }
      return;
    }
    if (event.type === 'session.ended') {
      const billedMs = (event as NexaraEvent & { billed_ms?: number }).billed_ms;
      if (typeof billedMs === 'number' && Number.isFinite(billedMs) && billedMs >= 0) this.billedMs = billedMs;
      this.finish();
      return;
    }
    if (event.type === 'error') {
      const error = new Error('Nexara provider returned an error');
      if (event.code && KEY_FATAL_EVENT_CODES.has(event.code)) {
        this.handleKeyFailure(generation, 'key_fatal', `event:${event.code}`, error);
        return;
      }
      if (event.code && KEY_RATE_LIMIT_EVENT_CODES.has(event.code)) {
        this.handleKeyFailure(generation, 'key_rate_limit', `event:${event.code}`, error);
        return;
      }
      if (event.code === 'billing_unavailable' || event.code === 'session_expired' || event.code === 'internal' || event.code === 'service_restart') {
        this.socketFailure(generation, error, event.code === 'service_restart' ? 1012 : undefined);
      } else this.terminalFailure(error);
    }
  }

  private classifyKeyFailure(closeCode: number | undefined, httpStatus?: number): { kind: 'key_fatal' | 'key_rate_limit'; reason: string } | undefined {
    if (httpStatus === 401 || httpStatus === 402 || httpStatus === 403) {
      return { kind: 'key_fatal', reason: `http:${httpStatus}` };
    }
    if (closeCode === 4402) {
      return { kind: 'key_fatal', reason: 'ws_close:4402' };
    }
    if (httpStatus === 429) {
      return { kind: 'key_rate_limit', reason: 'http:429' };
    }
    if (closeCode === 4010) {
      return { kind: 'key_rate_limit', reason: 'ws_close:4010' };
    }
    return undefined;
  }

  private handleKeyFailure(
    generation: number,
    kind: 'key_fatal' | 'key_rate_limit',
    reason: string,
    error: Error,
    additionalLostBytes = 0,
  ): void {
    if (this.done || this.closing || generation !== this.generation) return;
    this.generation++;
    clearTimeout(this.readinessTimer);
    this.clearPing();
    this.connection?.finish(true);
    this.connection = undefined;
    const unconfirmed = Math.max(0, this.sentAudioBytes - this.confirmedAudioBytes);
    const lostAudioBytes = unconfirmed + this.queuedBytes + this.partial.length + additionalLostBytes;
    const reconnectLostBytes = unconfirmed + this.partial.length + additionalLostBytes;
    this.sentAudioBytes = 0;
    this.confirmedAudioBytes = 0;
    this.partial = Buffer.alloc(0);
    this.ready = false;
    this.currentTurn.clear();
    this.provisionallyEndedTurns.clear();
    this.speechOnsets.clear();
    this.dispatch.length = 0;
    this.sessionStartedAt = 0;

    const prevLease = this.lease;
    if (prevLease) {
      this.flushLeaseUsage(prevLease);
      this.failedKeys.add(prevLease.key);
      if (kind === 'key_fatal') prevLease.reportAuthOrBillingFailure(reason);
      else prevLease.reportRateLimitFailure(reason);
      prevLease.release();
      this.lease = undefined;
    }

    const nextLease = this.pool.acquire(this.failedKeys);
    if (nextLease) {
      this.lease = nextLease;
      this.a.log.warn({ prevKeyId: prevLease?.keyId, nextKeyId: nextLease.keyId, reason }, 'nexara key failover');
      this.emitStatus('reconnecting', undefined, reconnectLostBytes);
      this.ws.terminate();
      this.reconnectTimer = setTimeout(() => { this.reconnectTimer = undefined; this.connect(); }, KEY_FAILOVER_DELAY_MS);
      this.reconnectTimer.unref();
      return;
    }

    this.emitStatus('unavailable', undefined, lostAudioBytes);
    this.finish(error);
    this.ws.terminate();
  }

  private socketFailure(generation: number, error: Error, closeCode: number | undefined, httpStatus?: number, additionalLostBytes = 0): void {
    if (this.done || this.closing || generation !== this.generation) return;
    const keyFailure = this.classifyKeyFailure(closeCode, httpStatus);
    if (keyFailure) {
      this.handleKeyFailure(generation, keyFailure.kind, keyFailure.reason, error, additionalLostBytes);
      return;
    }
    this.generation++;
    clearTimeout(this.readinessTimer);
    this.clearPing();
    this.connection?.finish(true);
    this.connection = undefined;
    const unconfirmed = Math.max(0, this.sentAudioBytes - this.confirmedAudioBytes);
    const lostAudioBytes = unconfirmed + this.queuedBytes + this.partial.length + additionalLostBytes;
    const reconnectLostBytes = unconfirmed + this.partial.length + additionalLostBytes;
    this.sentAudioBytes = 0;
    this.confirmedAudioBytes = 0;
    this.partial = Buffer.alloc(0);
    this.ready = false;
    this.currentTurn.clear();
    this.provisionallyEndedTurns.clear();
    this.speechOnsets.clear();
    this.dispatch.length = 0;
    if (this.sessionStartedAt > 0 && performance.now() - this.sessionStartedAt >= RETRY_RESET_AFTER_MS) this.retryAttempts = 0;
    this.sessionStartedAt = 0;
    const terminalCodes = new Set([4000, 4003, 4004, 4009, 4402]);
    const retryable = !terminalCodes.has(closeCode ?? -1)
      && ![401, 402, 429].includes(httpStatus ?? -1)
      && !error.message.includes('protocol error');
    if (retryable && this.retryAttempts < this.maxReconnects) {
      this.flushLeaseUsage(this.lease);
      this.emitStatus('reconnecting', undefined, reconnectLostBytes);
      const wait = RECONNECT_DELAYS_MS[this.retryAttempts++]!;
      this.ws.terminate();
      this.reconnectTimer = setTimeout(() => { this.reconnectTimer = undefined; this.connect(); }, wait);
      this.reconnectTimer.unref();
      return;
    }
    this.emitStatus('unavailable', undefined, lostAudioBytes);
    this.finish(error);
    this.ws.terminate();
  }

  private terminalFailure(error: Error): void {
    if (this.done) return;
    const ws = this.ws;
    this.generation++;
    this.clearPing();
    this.ready = false;
    this.connection?.finish(true);
    this.connection = undefined;
    this.emitStatus('unavailable', undefined, Math.max(0, this.sentAudioBytes - this.confirmedAudioBytes) + this.queuedBytes + this.partial.length);
    this.finish(error);
    ws.terminate();
  }

  private sendKeepalive(): void {
    if (!this.ready || this.closing || this.done || this.ws.readyState !== WebSocket.OPEN) return;
    const generation = this.generation;
    if (Date.now() - this.lastAudioAt >= KEEPALIVE_MS) {
      this.ws.send(JSON.stringify({ type: 'keepalive' }), (error) => {
        if (error) this.socketFailure(generation, new Error('Nexara keepalive send failed'), undefined);
      });
    }
    if (this.pingPayload !== undefined) return;
    const payload = Buffer.from(String(++this.pingSequence));
    const sentAt = performance.now();
    this.pingPayload = payload;
    this.pingSentAt = sentAt;
    this.pingTimer = setTimeout(() => {
      if (generation === this.generation && this.pingPayload === payload) {
        this.pingPayload = undefined;
        this.pingTimer = undefined;
      }
    }, PING_TIMEOUT_MS);
    this.pingTimer.unref();
    try {
      this.ws.ping(payload, undefined, (error) => {
        if (error && generation === this.generation && this.pingPayload === payload) this.clearPing();
      });
    } catch { this.clearPing(); }
  }

  private onPong(data: Buffer): void {
    if (!this.pingPayload || !data.equals(this.pingPayload)) return;
    const rttMs = performance.now() - this.pingSentAt;
    this.clearPing();
    this.emitStatus('connected', rttMs);
  }

  private clearPing(): void {
    clearTimeout(this.pingTimer);
    this.pingTimer = undefined;
    this.pingPayload = undefined;
    this.pingSentAt = 0;
  }

  private safeError(error: Error): Error {
    const code = (error as NodeJS.ErrnoException).code;
    const status = (error as Error & { statusCode?: number }).statusCode;
    return new Error(`Nexara connection failed${status ? ` (HTTP ${status})` : code ? ` (${code})` : ''}`);
  }

  private emitStatus(state: 'connecting' | 'connected' | 'reconnecting' | 'unavailable', rttMs?: number, lostAudioBytes?: number): void {
    this.o.onSignal({ kind: 'status', state,
      ...(typeof rttMs === 'number' && Number.isFinite(rttMs) ? { rttMs } : {}),
      ...(lostAudioBytes !== undefined ? { lostAudioBytes } : {}) });
  }

  private flushLeaseUsage(lease: NexaraKeyLease | undefined): void {
    if (!lease) return;
    const usageMs = this.billedMs ?? Math.round((this.leaseSentBytes / BYTES_PER_SEC) * 1000);
    this.leaseSentBytes = 0;
    this.billedMs = undefined;
    if (usageMs > 0) lease.recordUsage(usageMs);
  }

  private finish(error?: Error): void {
    if (this.done) return;
    this.done = true;
    const closedBilledMs = this.billedMs;
    this.connection?.finish(error !== undefined);
    this.connection = undefined;
    this.queue = [];
    this.queuedBytes = 0;
    this.partial = Buffer.alloc(0);
    clearInterval(this.keepalive);
    clearTimeout(this.drainTimer);
    clearTimeout(this.readinessTimer);
    clearTimeout(this.reconnectTimer);
    this.clearPing();
    this.ws.removeAllListeners();
    this.ws.on('error', () => {});
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) this.ws.terminate();
    this.flushLeaseUsage(this.lease);
    this.lease?.release();
    this.lease = undefined;
    this.onFinished();
    this.resolveDone();
    if (error) this.a.log.warn({ err: error.message }, 'nexara connection ended');
    this.o.onSignal(error ? { kind: 'closed', error, ...(closedBilledMs !== undefined ? { billedMs: closedBilledMs } : {}) }
      : { kind: 'closed', ...(closedBilledMs !== undefined ? { billedMs: closedBilledMs } : {}) });
  }
}
