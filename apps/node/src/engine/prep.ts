import type { Logger } from 'pino';
import { normalizeText } from './detector.js';

export interface ClosedUtterance { text: string; confidence: number | null; startSec: number; endSec: number; speechEndAt: number }
/** A closed utterance of the interviewer not yet handed out. */
export interface Closed { u: ClosedUtterance; pauseAt: number | null; started: boolean }
/** What the pause-to-confirmation state needs to know about a turn. */
export interface PrepRun { confirmed: boolean; turn: { question: string; marks: { decision?: number } } }
export interface PrepHooks<R, C> {
  /** Ends an unannounced preparation silently; `reason` goes to the feed (null on close). The slot is already empty. */
  discard(run: R, reason: string | null): void;
  /** The utterance reached the head of the queue for the first time. */
  begin(item: C): void;
  /** The utterance is free to go: no check holds it. */
  deliver(item: C): void;
}

/**
 * State of the interviewer lane between the pause and the confirmation: the turn nobody has taken yet (`hidden`),
 * the confirm timer, the model check, and the closed utterances in order, the first of which may wait for its check.
 */
export class Prep<R extends PrepRun, C extends Closed> {
  /** The hidden turn: a preparation (not announced) or an announced one nobody has taken yet. */
  hidden: R | null = null;
  readonly gate: CheckGate;
  private timer: NodeJS.Timeout | null = null;
  private readonly queue: C[] = [];
  private closed = false;
  private draining = false;

  constructor(private readonly hooks: PrepHooks<R, C>, log?: Logger) { this.gate = new CheckGate(log); }

  /** The hidden turn while it is only a preparation. */
  get pending(): R | null { return this.hidden && !this.hidden.confirmed ? this.hidden : null; }

  /** The preparation answers this very text. */
  isPendingText(text: string): boolean { return this.pending !== null && normalizeText(text) === normalizeText(this.pending.turn.question); }

  armTimer(ms: number, fire: () => void): void {
    this.clearTimer();
    this.timer = setTimeout(() => { this.timer = null; fire(); }, ms);
  }

  clearTimer(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  /** Ends the preparation before the announce, if there is one. */
  drop(reason: string | null): void {
    const run = this.pending;
    if (!run) return;
    this.hidden = null;
    this.hooks.discard(run, reason);
  }

  /** Drops the preparation and aborts the check (a new pause, a request of the client). */
  cancel(reason: string): void { this.drop(reason); this.gate.abort(); }

  /** New words: the preparation and the check are void, unless the closed utterance they belong to still waits for the check. */
  newWords(): void {
    this.clearTimer();
    const head = this.queue[0];
    if (head && this.gate.pendingFor(head.u.text)) return;
    this.drop('speech');
    this.gate.abort(); this.gate.forget();
  }

  /** The utterance closed: the preparation of the same text is taken for announce, a different one is dropped. */
  take(text: string, autoAnswer: boolean): R | null {
    this.clearTimer();
    const run = this.pending;
    if (!run) return null;
    if (autoAnswer && this.isPendingText(text)) return run;
    this.drop('speech');
    return null;
  }

  /** Starts the model check of the preparation `run`: yes marks the decision, no drops the preparation. */
  check(run: R, text: string, call: (signal: AbortSignal) => Promise<boolean>): void {
    this.gate.start(text, call, (yes) => {
      if (this.pending !== run) return;
      if (yes) run.turn.marks.decision = Date.now(); else this.drop('classifier');
    }, () => this.drain());
  }

  enqueue(item: C): void { this.queue.push(item); this.drain(); }

  /** Hands out the closed utterances in order; one waits while the model check of its text runs. */
  drain(): void {
    if (this.draining) return; // a check settled inside `begin` or `deliver`: the running loop looks at the queue again
    this.draining = true;
    try {
      for (let item = this.queue[0]; item && !this.closed; item = this.queue[0]) {
        if (!item.started) { item.started = true; this.hooks.begin(item); }
        if (this.gate.pendingFor(item.u.text)) return;
        this.queue.shift();
        this.hooks.deliver(item);
      }
    } finally { this.draining = false; }
  }

  /** The meeting closes: no timer, no check, no preparation stays; returns the utterances that were still waiting. */
  close(): C[] {
    this.closed = true;
    this.clearTimer();
    this.drop(null);
    this.gate.abort();
    return this.queue.splice(0);
  }
}

/** The model check of one uncertain utterance: runs next to the answer preparation; at most one at a time. */
interface Check { text: string; ac: AbortController; settled: boolean; onSettled: () => void }

/** The check between the pause and the confirmation: one at a time, with its answer. */
export class CheckGate {
  private cur: Check | null = null;
  private known: { text: string; yes: boolean } | null = null;

  constructor(private readonly log?: Logger) {}

  /** Starts a check, aborting a previous one. `onResult` runs only for an answer that was not aborted; `onSettled` after it or after an abort. */
  start(text: string, call: (signal: AbortSignal) => Promise<boolean>, onResult: (yes: boolean) => void, onSettled: () => void): void {
    this.abort();
    const check: Check = { text, ac: new AbortController(), settled: false, onSettled };
    this.cur = check; this.known = null;
    // a throwing callback is logged (class only) and never becomes an unhandled rejection; the waiters are released anyway
    const guarded = (fn: () => void): void => {
      try { fn(); } catch (err) { this.log?.warn({ error: err instanceof Error ? err.constructor.name : typeof err }, 'model check callback failed'); }
    };
    void call(check.ac.signal).then((yes) => {
      if (check.settled) return;
      check.settled = true;
      this.known = { text, yes };
      guarded(() => onResult(yes));
      guarded(onSettled);
    }).catch((err: unknown) => {
      this.log?.warn({ error: err instanceof Error ? err.constructor.name : typeof err }, 'model check failed');
      if (check.settled) return;
      check.settled = true;
      if (this.cur === check) this.cur = null;
      guarded(onSettled);
    });
  }

  /** A check of this text has not answered yet. */
  pendingFor(text: string): boolean { return this.cur !== null && !this.cur.settled && normalizeText(this.cur.text) === normalizeText(text); }

  /** The answer of the check of this text, once there is one. */
  answer(text: string): boolean | null { return this.known && normalizeText(this.known.text) === normalizeText(text) ? this.known.yes : null; }

  /** Forgets the answer: the utterance was handled or new words came. */
  forget(): void { this.known = null; }

  /** Aborts a pending check without a result; whoever waited for it is released. */
  abort(): void {
    const c = this.cur;
    this.cur = null;
    if (!c || c.settled) return;
    c.settled = true; c.ac.abort();
    c.onSettled();
  }
}
