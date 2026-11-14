import { normalizeText } from './detector.js';

/** The model check of one uncertain utterance: runs next to the answer preparation; at most one at a time. */
interface Check { text: string; ac: AbortController; settled: boolean; onSettled: () => void }

/** State of the check between the pause and the confirmation (the confirm timer and the preparation stay in the meeting). */
export class CheckGate {
  private cur: Check | null = null;
  private known: { text: string; yes: boolean } | null = null;

  /** Starts a check, aborting a previous one. `onResult` runs only for an answer that was not aborted; `onSettled` after it or after an abort. */
  start(text: string, call: (signal: AbortSignal) => Promise<boolean>, onResult: (yes: boolean) => void, onSettled: () => void): void {
    this.abort();
    const check: Check = { text, ac: new AbortController(), settled: false, onSettled };
    this.cur = check; this.known = null;
    void call(check.ac.signal).then((yes) => {
      if (check.settled) return;
      check.settled = true;
      this.known = { text, yes };
      onResult(yes);
      onSettled();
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
