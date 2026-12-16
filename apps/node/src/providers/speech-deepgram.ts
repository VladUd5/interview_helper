import WebSocket from 'ws';
import type { Logger } from 'pino';
import type { EngineConfig } from '../config.js';
import type { SpeechOpen, SpeechProvider, SpeechSignal, SpeechStream } from './speech.js';
import type { SpeechConnectionRecorder, SpeechConnectionsRecorder } from './speech-connections.js';

// recognition is always multilingual; the answer language is not a recognition setting
const DEFAULT_URL = 'wss://api.deepgram.com/v1/listen';
const BYTES_PER_SEC = 32_000;
const BUFFER_SEC = 5;
const KEEPALIVE_MS = 5000;
const KEEPALIVE_CHECK_MS = 1000;
const CLOSE_GRACE_MS = 2000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
/** Audio was sent and nothing came back for this long: Deepgram answers steadily while audio flows, so the socket is dead. */
const RECEIVE_WATCHDOG_MS = 10_000;

interface DeepgramMessage {
  type?: string; is_final?: boolean; speech_final?: boolean; last_word_end?: number;
  channel?: { alternatives?: { transcript?: string; confidence?: number; words?: { start: number; end: number }[] }[] };
}

/** Streaming speech recognition over the Deepgram live WebSocket. Never logs transcript text or the key. */
export class DeepgramSpeech implements SpeechProvider {
  constructor(private readonly a: { apiKey: string; url?: string; config: Pick<EngineConfig, 'pauseMs' | 'utteranceEndMs'>; log: Logger; handshakeTimeoutMs?: number; connections?: SpeechConnectionsRecorder }) {}

  open(o: SpeechOpen): SpeechStream {
    return new DeepgramStream(this.a, o);
  }
}

class DeepgramStream implements SpeechStream {
  private readonly ws: WebSocket;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private opened = false;
  private closing = false;
  private done = false;
  private lastSent = Date.now();
  private awaitingSince: number | null = null;
  private readonly timer: NodeJS.Timeout;
  private readonly connection: SpeechConnectionRecorder | undefined;
  private closeTimer: NodeJS.Timeout | undefined;

  constructor(private readonly a: ConstructorParameters<typeof DeepgramSpeech>[0], private readonly o: SpeechOpen) {
    this.connection = a.connections?.connection();
    const q = new URLSearchParams({
      model: o.model, language: 'multi', encoding: 'linear16', sample_rate: '16000', channels: '1',
      interim_results: 'true', endpointing: String(a.config.pauseMs), utterance_end_ms: String(a.config.utteranceEndMs),
      smart_format: 'true', punctuate: 'true', vad_events: 'true',
    });
    for (const t of o.terms) q.append('keyterm', t);
    this.ws = new WebSocket(`${a.url ?? DEFAULT_URL}?${q.toString()}`, { headers: { Authorization: `Token ${a.apiKey}` }, handshakeTimeout: a.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS });
    this.ws.on('open', () => this.onOpen());
    this.ws.on('message', (d, isBinary) => { this.awaitingSince = null; if (!isBinary) this.onMessage(d.toString()); });
    this.ws.on('error', (e) => this.finish(this.closing ? undefined : this.safeError(e)));
    this.ws.on('close', (code) => this.finish(this.closing ? undefined : new Error(`Deepgram connection closed with code ${code}`)));
    this.timer = setInterval(() => this.keepAlive(), KEEPALIVE_CHECK_MS);
    this.timer.unref();
  }

  write(pcm: Buffer): void {
    if (this.closing || this.done || pcm.length === 0) return;
    if (!this.opened) {
      this.pending.push(pcm);
      this.pendingBytes += pcm.length;
      const max = BUFFER_SEC * BYTES_PER_SEC;
      while (this.pendingBytes > max && this.pending.length > 0) {
        const over = this.pendingBytes - max;
        const head = this.pending[0]!;
        if (head.length <= over) { this.pending.shift(); this.pendingBytes -= head.length; }
        else { this.pending[0] = head.subarray(over); this.pendingBytes -= over; }
      }
      return;
    }
    this.sendAudio(pcm);
  }

  close(): void {
    if (this.closing || this.done) return;
    this.closing = true;
    this.connection?.finish(false);
    this.pending = [];
    this.pendingBytes = 0;
    clearInterval(this.timer);
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.send('{"type":"CloseStream"}');
      this.ws.close();
    } else if (this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.terminate();
    }
    this.closeTimer = setTimeout(() => this.ws.terminate(), CLOSE_GRACE_MS);
    this.closeTimer.unref();
  }

  abort(): void {
    if (this.done) return;
    this.closing = true;
    this.finish();
    this.ws.terminate();
  }

  private onOpen(): void {
    if (this.closing || this.done) return;
    this.opened = true;
    this.connection?.opened();
    this.lastSent = Date.now();
    const queued = this.pending;
    this.pending = [];
    this.pendingBytes = 0;
    for (const b of queued) this.sendAudio(b);
  }

  private sendAudio(pcm: Buffer): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    if (this.ws.bufferedAmount + pcm.length > 1024 * 1024) {
      this.finish(new Error('Deepgram socket send buffer overflow'));
      this.ws.terminate();
      return;
    }
    this.lastSent = Date.now();
    this.awaitingSince ??= this.lastSent;
    this.ws.send(pcm, (error) => {
      if (!error) this.connection?.audioSent(pcm.length);
      else if (!this.closing && !this.done) {
        this.finish(new Error('Deepgram audio send failed'));
        this.ws.terminate();
      }
    });
  }

  private keepAlive(): void {
    if (!this.opened || this.closing || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.awaitingSince !== null && Date.now() - this.awaitingSince >= RECEIVE_WATCHDOG_MS) {
      this.finish(new Error('Deepgram stopped answering'));
      this.ws.terminate();
      return;
    }
    if (Date.now() - this.lastSent < KEEPALIVE_MS) return;
    this.lastSent = Date.now();
    this.ws.send('{"type":"KeepAlive"}');
  }

  private onMessage(raw: string): void {
    if (this.closing || this.done) return;
    let m: DeepgramMessage;
    try { m = JSON.parse(raw) as DeepgramMessage; } catch { this.a.log.warn('deepgram sent a message that is not JSON'); return; }
    if (m.type === 'UtteranceEnd') {
      if (m.last_word_end !== -1) this.o.onSignal({ kind: 'utterance_end' });
      return;
    }
    if (m.type !== 'Results') return;
    const alt = m.channel?.alternatives?.[0];
    const text = (alt?.transcript ?? '').trim();
    if (text !== '') {
      if (m.is_final) {
        const words = alt?.words ?? [];
        const first = words[0], last = words[words.length - 1];
        this.o.onSignal({ kind: 'piece', text, confidence: alt?.confidence ?? 0, startSec: first?.start ?? 0, endSec: last?.end ?? first?.start ?? 0 });
      } else {
        this.o.onSignal({ kind: 'draft', text });
      }
    }
    if (m.speech_final) this.o.onSignal({ kind: 'pause' });
  }

  private safeError(error: Error): Error {
    const code = (error as NodeJS.ErrnoException).code;
    const status = (error as Error & { statusCode?: number }).statusCode;
    return new Error(`Deepgram connection failed${status ? ` (HTTP ${status})` : code ? ` (${code})` : ''}`);
  }

  private finish(error?: Error): void {
    if (this.done) return;
    this.done = true;
    this.connection?.finish(error !== undefined);
    this.pending = [];
    this.pendingBytes = 0;
    clearInterval(this.timer);
    clearTimeout(this.closeTimer);
    if (error) this.a.log.warn({ err: error.message }, 'deepgram connection ended');
    const s: SpeechSignal = error ? { kind: 'closed', error } : { kind: 'closed' };
    this.o.onSignal(s);
  }
}
