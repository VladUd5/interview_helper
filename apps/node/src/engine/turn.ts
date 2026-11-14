import { randomUUID } from 'node:crypto';
import type { AnswerMarks, AnswerOutcome, RequestKind } from '@ia/shared';
import type { EngineConfig } from '../config.js';
import type { AnswerReader } from './engine.js';

export type TurnState = 'preparing' | 'announced' | 'streaming' | 'finished';

interface ReaderImpl extends AnswerReader {
  put(s: string): void;
  end(): void;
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

  push(delta: string): void {
    if (this.state === 'finished') return;
    this.text += delta;
    this.deliver(this.reader, delta);
  }

  announce(): void {
    if (this.state !== 'preparing') return;
    this.state = 'announced';
    this.marks.confirm = Date.now();
    this.arm(this.config.announceTtlMs);
  }

  attach(): AnswerReader {
    this.clearTimer();
    const old = this.reader;
    this.reader = null;
    old?.end();
    const reader = this.makeReader();
    if (this.firstAttachAt === null) this.firstAttachAt = Date.now();
    if (this.state === 'announced') this.state = 'streaming';
    this.deliver(reader, this.text);
    if (this.state === 'finished') {
      // a finished answer reaches the reader in one piece: delivery ends no earlier than it began
      const first = this.marks.clientFirst;
      if (first !== undefined && this.marks.end !== undefined && this.marks.end < first) this.marks.end = first;
      reader.end();
    }
    else this.reader = reader;
    return reader;
  }

  /** A reader has taken this turn at least once. */
  get pickedUp(): boolean { return this.firstAttachAt !== null; }

  canAttach(now: number): boolean {
    if (this.state === 'preparing') return false;
    if (this.state === 'announced') return true;
    return this.firstAttachAt === null || now - this.firstAttachAt <= this.config.readerGraceMs;
  }

  finish(outcome: AnswerOutcome, tail?: string): void {
    if (this.state === 'finished') return;
    if (tail) { this.text += tail; this.deliver(this.reader, tail); }
    this.outcome = outcome;
    this.marks.end = Date.now();
    this.state = 'finished';
    this.clearTimer();
    this.reader?.end();
    this.reader = null;
  }

  private deliver(reader: ReaderImpl | null, s: string): void {
    if (!reader || s === '') return;
    if (this.marks.clientFirst === undefined) this.marks.clientFirst = Date.now();
    reader.put(s);
  }

  private arm(ms: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => { this.timer = null; this.onAbandoned(); }, ms);
  }

  private clearTimer(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  private makeReader(): ReaderImpl {
    const queue: string[] = [];
    let closed = false;
    let wake: (() => void) | null = null;
    const notify = (): void => { const w = wake; wake = null; w?.(); };
    const self: ReaderImpl = {
      put: (s) => { if (!closed) { queue.push(s); notify(); } },
      end: () => { closed = true; notify(); },
      close: () => {
        if (closed) return;
        closed = true; notify();
        if (this.reader === self) {
          this.reader = null;
          if (this.state !== 'finished') this.arm(this.config.readerGraceMs);
        }
      },
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const s = queue.shift();
          if (s !== undefined) { yield s; continue; }
          if (closed) return;
          await new Promise<void>((r) => { wake = r; });
        }
      },
    };
    return self;
  }
}
