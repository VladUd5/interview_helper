import { reviewItems, withDeadline, type ReviewFinish, type ReviewInput, type ReviewWorkerApi } from './client.js';

const MAX_GENERATOR_TIMEOUT_MS = 45_000;
const IDLE_POLL_MS = 1_000;
const MIN_IDLE_POLL_MS = 100;
const MAX_IDLE_POLL_MS = 60_000;
const MAX_BACKOFF_MS = 15_000;

export class PermanentReviewError extends Error {}

interface EvidenceReviewWorkerOptions {
  client: ReviewWorkerApi;
  /** An adapter must honor cancellation. There is no default adapter. */
  generate: (input: ReviewInput, signal: AbortSignal) => Promise<unknown>;
  generatorTimeoutMs?: number;
  idlePollMs?: number;
}

type IterationResult = 'idle' | 'finished' | 'stale' | 'stopped';

function waitForPoll(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(complete, delayMs);
    signal.addEventListener('abort', complete, { once: true });
    function complete() {
      clearTimeout(timer);
      signal.removeEventListener('abort', complete);
      resolve();
    }
  });
}

export class EvidenceReviewWorker {
  readonly #client: ReviewWorkerApi;
  readonly #generate: EvidenceReviewWorkerOptions['generate'];
  readonly #generatorTimeoutMs: number;
  readonly #idlePollMs: number;
  #busy = false;
  #generating = false;

  constructor(options: EvidenceReviewWorkerOptions) {
    const timeout = options.generatorTimeoutMs ?? MAX_GENERATOR_TIMEOUT_MS;
    if (!Number.isInteger(timeout) || timeout <= 0 || timeout > MAX_GENERATOR_TIMEOUT_MS) {
      throw new Error('Invalid review generator timeout');
    }
    const idlePollMs = options.idlePollMs ?? IDLE_POLL_MS;
    if (!Number.isInteger(idlePollMs) || idlePollMs < MIN_IDLE_POLL_MS || idlePollMs > MAX_IDLE_POLL_MS) {
      throw new Error('Invalid review poll interval');
    }
    this.#client = options.client;
    this.#generate = options.generate;
    this.#generatorTimeoutMs = timeout;
    this.#idlePollMs = idlePollMs;
  }

  async runOnce(signal: AbortSignal = new AbortController().signal): Promise<IterationResult> {
    if (signal.aborted) return 'stopped';
    if (this.#busy || this.#generating) return 'idle';
    this.#busy = true;
    try {
      const job = await this.#client.claim(signal);
      if (signal.aborted) return 'stopped';
      if (!job) return 'idle';

      const { meetingId, token, reviewVersion, coverage, events } = job;
      const identity = { meetingId, token };
      let finish: ReviewFinish;
      try {
        const result = await withDeadline(signal, this.#generatorTimeoutMs, async (generatorSignal) => {
          this.#generating = true;
          try {
            return await this.#generate({ reviewVersion, coverage, events }, generatorSignal);
          } finally {
            // Do not allow an adapter that ignored cancellation to overlap another job.
            this.#generating = false;
          }
        });
        const parsed = reviewItems.safeParse(result);
        finish = parsed.success ? { ...identity, outcome: 'completed', items: parsed.data } : { ...identity, outcome: 'failed' };
      } catch (error) {
        finish = { ...identity, outcome: error instanceof PermanentReviewError ? 'failed' : 'retryable' };
      }

      if (signal.aborted) return 'stopped';
      // An ambiguous finish is never replayed. Core decides whether the lease is reclaimed.
      return await this.#client.finish(finish, signal) ? 'finished' : 'stale';
    } catch (error) {
      if (signal.aborted) return 'stopped';
      throw error;
    } finally {
      this.#busy = false;
    }
  }

  async run(signal: AbortSignal): Promise<void> {
    const baseBackoffMs = Math.min(this.#idlePollMs, MAX_BACKOFF_MS);
    let backoffMs = baseBackoffMs;
    while (!signal.aborted) {
      let delayMs = this.#idlePollMs;
      try {
        const result = await this.runOnce(signal);
        backoffMs = baseBackoffMs;
        if (result === 'finished') continue;
      } catch {
        delayMs = backoffMs;
        backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
      }
      await waitForPoll(delayMs, signal);
    }
  }
}
