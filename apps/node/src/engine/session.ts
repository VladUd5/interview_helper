import { CoreError, type DesktopMaterialRef, type DesktopMaterialsStatus, type RequestKind } from '@ia/shared';
import { EngineError } from './engine.js';

// All meeting nodes must use the same fixed lease and handoff interval.
export const RUNTIME_LEASE_MS = 5_000;
export const RUNTIME_RENEW_MS = 2_500;
export const RUNTIME_DRAIN_MS = RUNTIME_LEASE_MS + 250;

const JOURNAL_BYTES = 1024 * 1024;
const JOURNAL_EVENTS = 1024;
const WATCH_BUFFER_BYTES = 256 * 1024;
const MAX_WATCHERS = 2;
const COMMAND_RECORDS = 512;
const MAX_TIMER_MS = 2_147_483_647;
export interface SessionScope { userId: string; meetingId: string; expectedEpoch: number; commandLease: string }
export interface SessionCommand extends SessionScope { opId: string }
export interface DesktopEvent {
  kind: 'utterance' | 'transcriptDraft' | 'questionState' | 'turnStarted' | 'answerDelta' | 'sectionEnded' | 'turnEnded' | 'turnMaterials' | 'answerRoute' | 'speechStatus' | 'speechRecognition' | 'autoChanged' | 'gap';
  turnId?: string; sourceQuestionId?: string; textDelta?: string; outcome?: string;
  questionId?: string; questionText?: string; enabled?: boolean; lane?: string; verdict?: string;
  materials?: DesktopMaterialRef[]; materialsStatus?: DesktopMaterialsStatus;
  requestKind?: RequestKind;
  model?: string; fallbackIndex?: number; ttftMs?: number; charactersPerSecond?: number;
  speechStatus?: string; apiRttMs?: number; lostAudioBytes?: number;
  recognitionMetric?: string; recognitionMs?: number; fallbackReason?: string;
  section?: 'short' | 'detail'; partIndex?: number;
}
export interface SessionEvent extends DesktopEvent { epoch: number; seq: number }
export interface EventReader extends AsyncIterable<SessionEvent> { close(error?: EngineError): void; checkActive?(): void }
interface Watcher { put(event: SessionEvent): void; close(error?: EngineError): void }

/** One epoch's bounded replay and command receipts. Nothing survives runtime loss. */
export class SessionJournal {
  private seq = 0;
  private bytes = 0;
  private readonly events: { event: SessionEvent; bytes: number }[] = [];
  private readonly watchers = new Set<Watcher>();
  private readonly commands = new Map<string, { digest: string; result: unknown; failed?: boolean }>();
  private closed = false;
  constructor(readonly epoch: number, private readonly onNoWatchers: () => void) {}
  get watching(): boolean { return this.watchers.size > 0; }

  command<T>(opId: string, digest: string, run: () => T): T {
    if (this.closed) throw new EngineError('session_not_active');
    const previous = this.commands.get(opId);
    if (previous) {
      if (previous.failed || previous.digest !== digest) throw new CoreError('not_resumable');
      return previous.result as T;
    }
    // Never evict a live receipt and silently purchase a second generation.
    if (this.commands.size >= COMMAND_RECORDS) throw new EngineError('limit');
    this.commands.set(opId, { digest, result: undefined, failed: true });
    const result = run();
    if (!this.closed) this.commands.set(opId, { digest, result });
    return result;
  }

  publish(event: DesktopEvent): void {
    if (this.closed) return;
    const envelope = { ...event, epoch: this.epoch, seq: ++this.seq };
    const bytes = Buffer.byteLength(JSON.stringify(envelope));
    this.events.push({ event: envelope, bytes }); this.bytes += bytes;
    while (this.events.length > JOURNAL_EVENTS || this.bytes > JOURNAL_BYTES) this.bytes -= this.events.shift()!.bytes;
    for (const watcher of [...this.watchers]) watcher.put(envelope);
  }

  watch(afterSeq: number, remainingMs: number, onClose?: (error: EngineError) => void): EventReader {
    if (this.closed) throw new EngineError('session_not_active');
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || afterSeq > this.seq) throw new CoreError('not_resumable');
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) throw new CoreError('not_resumable');
    if (this.watchers.size >= MAX_WATCHERS) throw new EngineError('limit');
    const queue: SessionEvent[] = [];
    let queuedBytes = 0;
    let closed = false;
    let failure: EngineError | undefined;
    let wake: (() => void) | undefined;
    let timer: NodeJS.Timeout | undefined;
    const notify = () => { const pending = wake; wake = undefined; pending?.(); };
    const watcher: Watcher = {
      put: (event) => {
        if (closed) return;
        const bytes = Buffer.byteLength(JSON.stringify(event));
        if (queuedBytes + bytes > WATCH_BUFFER_BYTES) { watcher.close(new EngineError('limit')); return; }
        queue.push(event); queuedBytes += bytes; notify();
      },
      close: (error) => {
        if (closed) return;
        closed = true; failure = error; queue.length = 0; queuedBytes = 0;
        if (timer) { clearTimeout(timer); timer = undefined; }
        this.watchers.delete(watcher); notify();
        if (!this.closed && this.watchers.size === 0) this.onNoWatchers();
        try { if (error) onClose?.(error); } catch { /* a broken transport must not interrupt runtime release */ }
      },
    };
    this.watchers.add(watcher);
    timer = setTimeout(() => watcher.close(new EngineError('session_not_active')), Math.min(Math.ceil(remainingMs), MAX_TIMER_MS));
    const first = this.events[0]?.event.seq ?? this.seq + 1;
    const gapEvent: SessionEvent | undefined = afterSeq < first - 1
      ? { epoch: this.epoch, seq: first - 1, kind: 'gap' }
      : undefined;
    const gapBytes = gapEvent ? Buffer.byteLength(JSON.stringify(gapEvent)) : 0;
    // If backlog (plus any leading gap) exceeds this reader's queue bound, explicitly drop it and restart from the live boundary.
    const backlog = this.events.filter(({ event }) => event.seq > afterSeq);
    const replayBytes = backlog.reduce((n, item) => n + item.bytes, 0);
    if (gapBytes + replayBytes > WATCH_BUFFER_BYTES) {
      watcher.put({ epoch: this.epoch, seq: this.seq, kind: 'gap' });
    } else {
      if (gapEvent) watcher.put(gapEvent);
      for (const { event } of backlog) watcher.put(event);
    }
    return {
      close: watcher.close,
      async *[Symbol.asyncIterator]() {
        try {
          for (;;) {
            if (failure) throw failure;
            const event = queue.shift();
            if (event) { queuedBytes -= Buffer.byteLength(JSON.stringify(event)); yield event; continue; }
            if (closed) return;
            await new Promise<void>((resolve) => { wake = resolve; });
          }
        } finally { watcher.close(); }
      },
    };
  }

  close(error: EngineError): void {
    this.closed = true;
    for (const watcher of [...this.watchers]) watcher.close(error);
    this.events.length = 0; this.bytes = 0; this.commands.clear();
  }
}
