import type { Lane, SpeechModel } from '@ia/shared';
import type { EngineConfig } from '../config.js';
import type { SpeechProvider, SpeechSignal, SpeechStream } from '../providers/speech.js';
import { EngineError } from './engine.js';

export interface LaneEvents {
  draft(text: string): void;
  pause(a: { text: string; speechEndAt: number }): void;
  utterance(u: { text: string; confidence: number | null; startSec: number; endSec: number; speechEndAt: number; speaker?: string }): void;
  reconnect(attempt: number): void;
  status?(status: string, rttMs?: number, lostAudioBytes?: number): void;
  recognition?(metric: 'firstWord' | 'silenceToFinal', ms: number): void;
}

const BYTES_PER_SEC = 32_000;
const TABLE_STEP_BYTES = 3_200; // 100 ms of audio
const BACKOFF_MS = [500, 1000, 2000, 4000, 8000];
/** A connection that lived this long counts as healthy even when the provider sent no signals. */
const HEALTHY_LIFETIME_MS = BACKOFF_MS.at(-1)!;

interface Piece { text: string; confidence: number; startSec: number; endSec: number; speaker?: string }
interface Arrival { pos: number; at: number }
interface Buffered { buf: Buffer; at: number }

export class AudioLane {
  private readonly lane: Lane;
  private readonly provider: SpeechProvider;
  private readonly model: SpeechModel;
  private readonly language: string;
  private readonly terms: string[];
  private readonly config: EngineConfig;
  private readonly events: LaneEvents;
  private readonly onBytesDropped?: (n: number) => void;
  private readonly canServe?: () => boolean;
  private readonly diarize: boolean;

  private stream: SpeechStream | null = null;
  private gen = 0;
  private closed = false;
  private failures = 0;
  private connectedAt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private watchdog: NodeJS.Timeout | null = null;

  private held: Buffer | null = null;           // odd byte waiting for its pair
  private sent = 0;                             // bytes sent over the current connection
  private table: Arrival[] = [];
  private offline: Buffered[] = [];             // audio that arrived while disconnected
  private offlineBytes = 0;

  private pieces: Piece[] = [];
  private draft = '';
  private draftSpeaker: string | undefined;
  private transcript = '';
  private transcriptSpeaker: string | undefined;
  private silence?: { turn: number; at: number };

  constructor(a: { lane: Lane; provider: SpeechProvider; model: SpeechModel; language: string; terms: string[];
                   config: EngineConfig; events: LaneEvents; onBytesDropped?: (n: number) => void;
                   canServe?: () => boolean; diarize?: boolean }) {
    this.lane = a.lane; this.provider = a.provider; this.model = a.model; this.language = a.language;
    this.terms = a.terms; this.config = a.config; this.events = a.events; this.onBytesDropped = a.onBytesDropped;
    this.canServe = a.canServe;
    this.diarize = a.diarize ?? a.config.singleChannelDiarize;
    this.connect();
  }

  write(pcm: Buffer): void {
    if (pcm.length > this.config.maxChunkBytes) throw new EngineError('bad_request', 'audio chunk too large');
    if (!this.active() || pcm.length === 0) return;
    let buf = this.held ? Buffer.concat([this.held, pcm]) : pcm;
    this.held = null;
    if (buf.length % 2 === 1) {
      this.held = Buffer.from(buf.subarray(buf.length - 1));
      buf = buf.subarray(0, buf.length - 1);
    }
    if (buf.length === 0) return;
    const at = Date.now();
    if (this.stream) this.send(this.stream, buf, at);
    else if (!this.provider.authoritativeTurns) this.keepOffline(Buffer.from(buf), at);
  }

  /** A new capture stream can explicitly retry a terminal authoritative provider failure. */
  retry(): void {
    if (this.provider.authoritativeTurns && this.stream === null && this.active()) this.connect();
  }

  /** Forgets the half sample held from the previous client stream; the next stream starts on a sample boundary. */
  resetInput(): void {
    this.held = null;
  }

  /** Size of the arrival-time table (for tests). */
  tableSize(): number {
    return this.table.length;
  }

  commit(): void {
    if (!this.provider.authoritativeTurns) this.closeUtterance();
  }

  openText(): string {
    if (this.provider.authoritativeTurns) return this.transcript.trim();
    return [...this.pieces.map((p) => p.text), ...(this.draft ? [this.draft] : [])].join(' ');
  }

  close(abort = false): void {
    if (this.closed) return;
    this.closed = true;
    this.gen++;
    this.clearWatchdog();
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    const s = this.stream;
    this.stream = null;
    if (abort && s?.abort) s.abort();
    else s?.close();
  }

  private active(): boolean {
    return !this.closed && (this.canServe?.() ?? true);
  }

  private connect(): void {
    if (!this.active()) return;
    const gen = ++this.gen;
    this.connectedAt = Date.now();
    let stream: SpeechStream;
    try {
      stream = this.provider.open({
        lane: this.lane, model: this.model.model, language: this.language, terms: this.terms,
        ...(this.diarize ? { diarize: true } : {}),
        onSignal: (s) => { if (gen === this.gen && this.active()) this.onSignal(s); },
      });
    } catch {
      if (this.provider.authoritativeTurns) this.events.status?.('unavailable');
      else this.scheduleReconnect();
      return;
    }
    this.stream = stream;
    this.sent = 0;
    this.table = [];
    const queued = this.offline;
    this.offline = []; this.offlineBytes = 0;
    for (const b of queued) {
      if (gen !== this.gen || this.stream !== stream || !this.active()) break;
      this.send(stream, b.buf, b.at);
    }
  }

  private send(stream: SpeechStream, buf: Buffer, at: number): void {
    if (this.provider.authoritativeTurns) { stream.write(buf); return; }
    this.sent += buf.length;
    const last = this.table[this.table.length - 1];
    if (!last || this.sent - last.pos >= TABLE_STEP_BYTES) this.table.push({ pos: this.sent, at });
    stream.write(buf);
  }

  private keepOffline(buf: Buffer, at: number): void {
    this.offline.push({ buf, at });
    this.offlineBytes += buf.length;
    const cap = Math.floor((this.config.audioBufferMs * BYTES_PER_SEC) / 1000 / 2) * 2;
    for (let head = this.offline[0]; head && this.offlineBytes > cap; head = this.offline[0]) {
      const excess = this.offlineBytes - cap;
      if (head.buf.length <= excess) {
        this.offline.shift();
        this.offlineBytes -= head.buf.length;
        this.onBytesDropped?.(head.buf.length);
      } else {
        const cut = Math.ceil(excess / 2) * 2; // stay on a sample boundary
        head.buf = head.buf.subarray(cut);
        this.offlineBytes -= cut;
        this.onBytesDropped?.(cut);
      }
    }
  }

  private scheduleReconnect(): void {
    if (!this.active()) return;
    const attempt = ++this.failures;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.active()) return;
      this.events.reconnect(attempt);
      this.connect();
    }, BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length) - 1]);
  }

  private onSignal(s: SpeechSignal): void {
    switch (s.kind) {
      case 'status':
        if (s.state === 'reconnecting' || s.state === 'unavailable') {
          this.transcript = '';
          this.transcriptSpeaker = undefined;
          this.silence = undefined;
        }
        if (s.lostAudioBytes) this.onBytesDropped?.(s.lostAudioBytes);
        this.events.status?.(s.state, s.rttMs === undefined ? undefined : Math.round(s.rttMs), s.lostAudioBytes);
        return;
      case 'transcript':
        if (s.speaker !== undefined) this.transcriptSpeaker = s.speaker;
        this.transcript = (this.transcript + s.text).slice(-this.config.transcriptChars);
        this.events.draft(this.transcript);
        if (s.firstWordMs !== undefined && Number.isFinite(s.firstWordMs) && s.firstWordMs >= 0) {
          this.events.recognition?.('firstWord', Math.round(s.firstWordMs));
        }
        return;
      case 'speech_resumed':
        if (this.silence?.turn === s.turn) this.silence = undefined;
        return;
      case 'speech_ended':
        if (typeof s.turn === 'number') this.silence = { turn: s.turn, at: performance.now() };
        return; // Audible pause is not a final turn; no watchdog and no speculative publication.
      case 'turn_end': {
        const hadDraft = this.transcript.length > 0;
        const speaker = s.speaker ?? this.transcriptSpeaker;
        this.transcript = '';
        this.transcriptSpeaker = undefined;
        if (this.silence && this.silence.turn === s.turn && s.text.trim()) {
          this.events.recognition?.('silenceToFinal', Math.round(performance.now() - this.silence.at));
        }
        this.silence = undefined;
        if (s.text.trim()) this.events.utterance({ text: s.text, confidence: s.confidence ?? null,
          startSec: s.startSec, endSec: s.endSec, speechEndAt: Date.now(),
          ...(speaker !== undefined ? { speaker } : {}) });
        else if (hadDraft) this.events.draft('');
        return;
      }
      case 'closed': {
        this.gen++; // later signals of this connection are stale
        const old = this.stream;
        this.stream = null;
        try { old?.close(); } catch { /* already gone */ }
        if (this.provider.authoritativeTurns) {
          const hadDraft = this.transcript.length > 0;
          this.transcript = '';
          this.transcriptSpeaker = undefined;
          if (hadDraft) this.events.draft('');
          return;
        }
        if (Date.now() - this.connectedAt >= HEALTHY_LIFETIME_MS) this.failures = 0;
        this.scheduleReconnect();
        return;
      }
      case 'draft':
        this.failures = 0;
        if (s.speaker !== undefined) this.draftSpeaker = s.speaker;
        if (s.text !== this.draft) {
          this.draft = s.text;
          if (s.text) { this.clearWatchdog(); this.events.draft(s.text); }
        }
        return;
      case 'piece':
        this.failures = 0;
        this.clearWatchdog();
        this.pieces.push({ text: s.text, confidence: s.confidence, startSec: s.startSec, endSec: s.endSec,
          ...((s.speaker ?? this.draftSpeaker) !== undefined ? { speaker: s.speaker ?? this.draftSpeaker } : {}) });
        this.draft = '';
        this.draftSpeaker = undefined;
        return;
      case 'pause': {
        this.failures = 0;
        const text = this.openText();
        if (!text) return;
        this.events.pause({ text, speechEndAt: this.arrivalAt(this.pieces.at(-1)?.endSec) });
        this.clearWatchdog();
        this.watchdog = setTimeout(() => { this.watchdog = null; this.closeUtterance(); }, this.config.watchdogMs);
        return;
      }
      case 'utterance_end':
        this.failures = 0;
        this.closeUtterance();
        return;
    }
  }

  private closeUtterance(): void {
    this.clearWatchdog();
    const pieces = this.pieces;
    const draft = this.draft;
    const draftSpeaker = this.draftSpeaker;
    this.pieces = [];
    this.draft = '';
    this.draftSpeaker = undefined;
    if (pieces.length > 0) {
      const text = pieces.map((p) => p.text).join(' ');
      const confidence = pieces.reduce((n, p) => n + p.confidence, 0) / pieces.length;
      const startSec = pieces[0]!.startSec;
      const endSec = pieces[pieces.length - 1]!.endSec;
      let speaker: string | undefined;
      for (const p of pieces) {
        if (p.speaker !== undefined) speaker = p.speaker;
      }
      this.events.utterance({ text, confidence, startSec, endSec, speechEndAt: this.arrivalAt(endSec),
        ...(speaker !== undefined ? { speaker } : {}) });
      this.trimTable(endSec);
    } else if (draft) {
      this.events.utterance({ text: draft, confidence: 0, startSec: 0, endSec: 0, speechEndAt: this.arrivalAt(undefined),
        ...(draftSpeaker !== undefined ? { speaker: draftSpeaker } : {}) });
    }
  }

  /** The next utterance cannot end before this one did: drop the entries before its end, keep the last one as the fallback. */
  private trimTable(endSec: number): void {
    const bytes = endSec * BYTES_PER_SEC;
    const keep = this.table.findIndex((e) => e.pos >= bytes);
    this.table = keep === -1 ? this.table.slice(-1) : this.table.slice(keep);
  }

  /** Arrival time of the audio at `endSec` of the current connection; undefined means the latest audio. */
  private arrivalAt(endSec: number | undefined): number {
    if (this.table.length === 0) return Date.now();
    if (endSec !== undefined) {
      const bytes = endSec * BYTES_PER_SEC;
      const hit = this.table.find((e) => e.pos >= bytes);
      if (hit) return hit.at;
    }
    return this.table[this.table.length - 1]!.at;
  }

  private clearWatchdog(): void {
    if (this.watchdog) { clearTimeout(this.watchdog); this.watchdog = null; }
  }
}
