import { randomUUID } from 'node:crypto';
import type { AnswerMarks, AnswerOutcome, AnswerSection, AnswerSectionName, RequestKind } from '@ia/shared';
import type { EngineConfig } from '../config.js';
import { EngineError, type AnswerChunkMetadata, type AnswerReader, type AnswerReaderOptions } from './engine.js';
import { splitStreamingDelta } from './generation.js';

export type TurnState = 'preparing' | 'announced' | 'streaming' | 'finished';

interface ReaderImpl extends AnswerReader {
  put(s: string, compatibilityTail?: boolean, metadata?: AnswerChunkMetadata): void;
  end(interrupted?: boolean): void;
}

/** Ответ на одну реплику: копит текст, раздаёт его читателям, следит за брошенностью. */
export class Turn {
  readonly id = randomUUID();
  readonly kind: RequestKind;
  readonly question: string;
  readonly marks: AnswerMarks = {};
  state: TurnState;
  outcome: AnswerOutcome | null = null;
  text = '';
  private readonly sectionChunks: { text: string; metadata: AnswerChunkMetadata }[] = [];
  private readonly sectionText = new Map<AnswerSectionName, { text: string; parts: number; outcome?: AnswerOutcome }>();

  private reader: ReaderImpl | null = null;
  private firstAttachAt: number | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly config: Pick<EngineConfig, 'announceTtlMs' | 'readerGraceMs'>;
  private readonly onAbandoned: () => void;

  constructor(a: {
    kind: RequestKind; question: string; state: 'preparing' | 'streaming';
    config: Pick<EngineConfig, 'announceTtlMs' | 'readerGraceMs'>; onAbandoned(): void;
  }) {
    this.kind = a.kind; this.question = a.question; this.state = a.state;
    this.config = a.config; this.onAbandoned = a.onAbandoned;
  }

  push(delta: string, section?: AnswerSectionName): number | undefined {
    if (this.state === 'finished') return;
    this.text += delta;
    let metadata: AnswerChunkMetadata | undefined;
    if (section && delta) {
      let value = this.sectionText.get(section);
      if (!value) { value = { text: '', parts: 0 }; this.sectionText.set(section, value); }
      value.text += delta;
      metadata = { section, partIndex: value.parts++ };
      this.sectionChunks.push({ text: delta, metadata });
    }
    this.deliver(this.reader, delta, false, metadata);
    return metadata?.partIndex;
  }

  endSection(section: AnswerSectionName, outcome: AnswerOutcome): boolean {
    const value = this.sectionText.get(section);
    if (!value || value.outcome !== undefined) return false;
    value.outcome = outcome;
    const metadata = { section, sectionOutcome: outcome };
    this.sectionChunks.push({ text: '', metadata });
    this.reader?.put('', false, metadata);
    return true;
  }

  answerSections(outcome: AnswerOutcome): AnswerSection[] {
    return [...this.sectionText].map(([section, value]) => ({ section, text: value.text, outcome: value.outcome ?? outcome }));
  }

  announce(): void {
    if (this.state !== 'preparing') return;
    this.state = 'announced';
    this.marks.confirm = Date.now();
    this.arm(this.config.announceTtlMs);
  }

  attach(options?: AnswerReaderOptions): AnswerReader {
    this.clearTimer();
    const old = this.reader;
    this.reader = null;
    old?.end(true);
    const structured = Boolean(options?.structured);
    const reader = this.makeReader(options);
    if (this.firstAttachAt === null) this.firstAttachAt = Date.now();
    if (this.state === 'announced') this.state = 'streaming';
    if (this.state !== 'finished') this.reader = reader;
    if (structured && this.state === 'finished' && this.outcome !== 'done') { reader.end(true); return reader; }
    if (structured && this.sectionChunks.length) {
      for (const chunk of this.sectionChunks) {
        if (chunk.text) this.deliver(reader, chunk.text, false, chunk.metadata);
        else reader.put('', false, chunk.metadata);
      }
    } else {
      for (const part of splitStreamingDelta(this.text)) this.deliver(reader, part);
    }
    if (this.state === 'finished') {
      // a finished answer reaches the reader in one piece: delivery ends no earlier than it began
      const first = this.marks.clientFirst;
      if (first !== undefined && this.marks.end !== undefined && this.marks.end < first) this.marks.end = first;
      reader.end();
    }
    return reader;
  }

  canAttach(now: number): boolean {
    if (this.state === 'preparing') return false;
    if (this.state === 'announced') return true;
    return this.firstAttachAt === null || now - this.firstAttachAt <= this.config.readerGraceMs;
  }

  finish(outcome: AnswerOutcome, tail?: string): void {
    if (this.state === 'finished') return;
    if (tail) { this.text += tail; this.deliver(this.reader, tail, true); }
    this.outcome = outcome;
    this.marks.end = Date.now();
    this.state = 'finished';
    this.clearTimer();
    this.reader?.end(outcome !== 'done');
    this.reader = null;
  }

  private deliver(reader: ReaderImpl | null, s: string, compatibilityTail = false, metadata?: AnswerChunkMetadata): void {
    if (!reader || s === '') return;
    if (this.marks.clientFirst === undefined) this.marks.clientFirst = Date.now();
    reader.put(s, compatibilityTail, metadata);
  }

  private arm(ms: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => { this.timer = null; this.onAbandoned(); }, ms);
  }

  private clearTimer(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  private makeReader(options?: AnswerReaderOptions): ReaderImpl {
    const structured = Boolean(options?.structured);
    const queue: { text: string; metadata?: AnswerChunkMetadata }[] = [];
    let currentChunk: AnswerChunkMetadata | undefined;
    let closed = false;
    let interrupted = false;
    let bytes = 0;
    let failure: EngineError | null = null;
    let wake: (() => void) | null = null;
    const notify = (): void => { const w = wake; wake = null; w?.(); };
    const self: ReaderImpl = {
      turnId: this.id,
      get currentChunk() { return currentChunk; },
      put: (s, compatibilityTail, metadata) => {
        if (closed || (structured && compatibilityTail)) return;
        if (metadata?.sectionOutcome && !structured) return;
        // Delimiters belong only to the original compatibility text, not to either structured section.
        if (structured && !metadata && this.sectionChunks.length) return;
        const size = options ? Buffer.byteLength(s, 'utf8') : 0;
        if (options && bytes + size > options.maxBufferedBytes) {
          failure = new EngineError('limit');
          self.close();
          options.onOverflow();
          return;
        }
        bytes += size; queue.push({ text: s, metadata }); notify();
      },
      end: (isInterrupted) => {
        if (isInterrupted) interrupted = true;
        closed = true;
        notify();
      },
      close: () => {
        interrupted = false;
        if (options) { queue.length = 0; bytes = 0; }
        if (closed) return;
        closed = true; notify();
        if (this.reader === self) {
          this.reader = null;
          if (this.state !== 'finished') this.arm(this.config.readerGraceMs);
        }
      },
      async *[Symbol.asyncIterator]() {
        for (;;) {
          if (failure) throw failure;
          const chunk = queue.shift();
          if (chunk !== undefined) {
            if (options) bytes -= Buffer.byteLength(chunk.text, 'utf8');
            currentChunk = chunk.metadata; yield chunk.text; continue;
          }
          if (closed) {
            if (interrupted) options?.onInterrupted?.();
            return;
          }
          await new Promise<void>((r) => { wake = r; });
        }
      },
    };
    return self;
  }
}
