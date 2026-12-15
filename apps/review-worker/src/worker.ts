import { randomUUID } from 'node:crypto';
import {
  reviewItems,
  reviewV2Output,
  withDeadline,
  type AuthorizeReviewModelCall,
  type ReviewFinish,
  type ReviewInput,
  type ReviewInputV2,
  type ReviewV2FinishChunk,
  type ReviewV2FinishSynthesis,
  type ReviewWorkerApi,
  type ReviewWorkerModelStatus,
  type ReviewWorkerV2Api,
} from './client.js';
import { classifyReviewModelError } from './local-model.js';

const MAX_GENERATOR_TIMEOUT_MS = 45_000;
const IDLE_POLL_MS = 1_000;
const MIN_IDLE_POLL_MS = 100;
const MAX_IDLE_POLL_MS = 60_000;
const MAX_BACKOFF_MS = 15_000;
const MAX_HEARTBEAT_INTERVAL_MS = 20_000;
const GENERATION_HEARTBEAT_INTERVAL_MS = 15_000;

export class PermanentReviewError extends Error {}
export class ReviewAccessDenied extends PermanentReviewError {}

function reviewCallAuthorization(
  job: { authorizationRequired?: true; meetingId: string; token: string },
  client: ReviewWorkerApi | ReviewWorkerV2Api,
): AuthorizeReviewModelCall | undefined {
  if (!job.authorizationRequired) return;
  if (!client.authorizeCall) throw new ReviewAccessDenied();
  const lease = { meetingId: job.meetingId, token: job.token };
  return (callIndex, signal, usage) => client.authorizeCall!(lease, callIndex, signal, usage);
}

interface EvidenceReviewWorkerV1Options {
  protocolVersion?: 1;
  client: ReviewWorkerApi;
  /** An adapter must honor cancellation. There is no default adapter. */
  generate: (input: ReviewInput, signal: AbortSignal, authorize?: AuthorizeReviewModelCall) => Promise<unknown>;
  generatorTimeoutMs?: number;
  idlePollMs?: number;
}

export interface EvidenceReviewWorkerV2Options {
  protocolVersion: 2;
  client: ReviewWorkerV2Api;
  generateV2: (input: ReviewInputV2, signal: AbortSignal, authorize?: AuthorizeReviewModelCall) => Promise<unknown>;
  workerId?: string;
  heartbeatIntervalMs?: number;
  generatorTimeoutMs?: number;
  idlePollMs?: number;
  now?: () => number;
}

export type EvidenceReviewWorkerOptions = EvidenceReviewWorkerV1Options | EvidenceReviewWorkerV2Options;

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
  readonly #protocolVersion: 1 | 2;
  readonly #clientV1?: ReviewWorkerApi;
  readonly #generateV1?: EvidenceReviewWorkerV1Options['generate'];
  readonly #clientV2?: ReviewWorkerV2Api;
  readonly #generateV2?: EvidenceReviewWorkerV2Options['generateV2'];
  readonly #workerId: string;
  readonly #heartbeatIntervalMs: number;
  readonly #now: () => number;
  readonly #generatorTimeoutMs: number;
  readonly #idlePollMs: number;
  #busy = false;
  #generating = false;
  #modelStatus: ReviewWorkerModelStatus = 'unknown';
  #lastError: string | null = null;
  #lastHeartbeatAt = -Infinity;

  constructor(options: EvidenceReviewWorkerV2Options);
  constructor(options: EvidenceReviewWorkerV1Options);
  constructor(options: EvidenceReviewWorkerOptions) {
    const timeout = options.generatorTimeoutMs ?? MAX_GENERATOR_TIMEOUT_MS;
    if (!Number.isInteger(timeout) || timeout <= 0 || timeout > MAX_GENERATOR_TIMEOUT_MS) {
      throw new Error('Invalid review generator timeout');
    }
    const idlePollMs = options.idlePollMs ?? IDLE_POLL_MS;
    if (!Number.isInteger(idlePollMs) || idlePollMs < MIN_IDLE_POLL_MS || idlePollMs > MAX_IDLE_POLL_MS) {
      throw new Error('Invalid review poll interval');
    }
    this.#generatorTimeoutMs = timeout;
    this.#idlePollMs = idlePollMs;

    if (options.protocolVersion === 2) {
      const workerId = options.workerId ?? `review-worker-${randomUUID().slice(0, 8)}`;
      if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(workerId)) {
        throw new Error('Invalid review worker ID');
      }
      const hbInterval = options.heartbeatIntervalMs ?? Math.min(idlePollMs * 3, MAX_HEARTBEAT_INTERVAL_MS);
      if (!Number.isInteger(hbInterval) || hbInterval < 0 || hbInterval > 60_000) {
        throw new Error('Invalid review heartbeat interval');
      }
      this.#protocolVersion = 2;
      this.#clientV2 = options.client;
      this.#generateV2 = options.generateV2;
      this.#workerId = workerId;
      this.#heartbeatIntervalMs = hbInterval;
      this.#now = options.now ?? Date.now;
    } else {
      this.#protocolVersion = 1;
      this.#clientV1 = options.client;
      this.#generateV1 = options.generate;
      this.#workerId = 'legacy-v1';
      this.#heartbeatIntervalMs = MAX_HEARTBEAT_INTERVAL_MS;
      this.#now = Date.now;
    }
  }

  get modelStatus(): ReviewWorkerModelStatus {
    return this.#modelStatus;
  }

  get lastError(): string | null {
    return this.#lastError;
  }

  async #maybeSendHeartbeat(signal: AbortSignal, force = false): Promise<void> {
    if (this.#protocolVersion !== 2 || !this.#clientV2 || signal.aborted) return;
    const now = this.#now();
    if (!force && now - this.#lastHeartbeatAt < this.#heartbeatIntervalMs) return;
    try {
      const ok = await this.#clientV2.heartbeat({
        workerId: this.#workerId,
        protocolVersion: 2,
        modelStatus: this.#modelStatus,
        lastError: this.#lastError,
      }, signal);
      if (ok) this.#lastHeartbeatAt = this.#now();
    } catch {
      // Heartbeat failure is non-fatal; never leak transport diagnostics or abort work.
    }
  }

  async #updateModelReadiness(
    nextStatus: ReviewWorkerModelStatus,
    nextError: string | null,
    signal: AbortSignal,
  ): Promise<void> {
    const changed = this.#modelStatus !== nextStatus || this.#lastError !== nextError;
    this.#modelStatus = nextStatus;
    this.#lastError = nextStatus === 'verified' ? null : nextError;
    if (changed) {
      await this.#maybeSendHeartbeat(signal, true);
    }
  }

  async #runOnceV1(signal: AbortSignal): Promise<IterationResult> {
    const job = await this.#clientV1!.claim(signal);
    if (signal.aborted) return 'stopped';
    if (!job) return 'idle';

    const { meetingId, token, reviewVersion, coverage, events } = job;
    const identity = { meetingId, token };
    let finish: ReviewFinish;
    try {
      const result = await withDeadline(signal, this.#generatorTimeoutMs, async (generatorSignal) => {
        this.#generating = true;
        try {
          const authorize = reviewCallAuthorization(job, this.#clientV1!);
          return await this.#generateV1!({ reviewVersion, coverage, events }, generatorSignal,
            ...(authorize ? [authorize] : []));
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
    return await this.#clientV1!.finish(finish, signal) ? 'finished' : 'stale';
  }

  async #runOnceV2(signal: AbortSignal): Promise<IterationResult> {
    const job = await this.#clientV2!.claimV2(signal);
    if (signal.aborted) return 'stopped';

    // Report worker heartbeat on successful control-plane poll (without probing the model).
    await this.#maybeSendHeartbeat(signal, false);
    if (signal.aborted) return 'stopped';
    if (!job) return 'idle';

    let generatedOutput: ReturnType<typeof reviewV2Output.safeParse> | null = null;
    let failureOutcome: 'retryable' | 'failed' = 'failed';
    let failureCode: string | undefined;

    try {
      const rawResult = await withDeadline(signal, this.#generatorTimeoutMs, async (generatorSignal) => {
        this.#generating = true;
        let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
        let heartbeatInFlight = false;
        const stopHeartbeatTimer = () => {
          if (heartbeatTimer !== undefined) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = undefined;
          }
        };
        generatorSignal.addEventListener('abort', stopHeartbeatTimer, { once: true });
        heartbeatTimer = setInterval(() => {
          if (!this.#generating || generatorSignal.aborted || heartbeatInFlight) return;
          heartbeatInFlight = true;
          void this.#maybeSendHeartbeat(generatorSignal, true).finally(() => {
            heartbeatInFlight = false;
          });
        }, GENERATION_HEARTBEAT_INTERVAL_MS);
        heartbeatTimer.unref?.();
        try {
          const authorize = reviewCallAuthorization(job, this.#clientV2!);
          if (job.stage === 'chunk') {
            const { reviewVersion, stage, ordinal, plannedChunks, budgetChunks, chunk, coverage, segments } = job;
            return await this.#generateV2!(
              { reviewVersion, stage, ordinal, plannedChunks, budgetChunks, chunk, coverage, segments },
              generatorSignal,
              ...(authorize ? [authorize] : []),
            );
          }
          const { reviewVersion, stage, coverage, chunks } = job;
          return await this.#generateV2!({ reviewVersion, stage, coverage, chunks }, generatorSignal,
            ...(authorize ? [authorize] : []));
        } finally {
          stopHeartbeatTimer();
          generatorSignal.removeEventListener('abort', stopHeartbeatTimer);
          this.#generating = false;
        }
      });
      if (signal.aborted) return 'stopped';
      generatedOutput = reviewV2Output.safeParse(rawResult);
      if (generatedOutput.success) {
        await this.#updateModelReadiness('verified', null, signal);
      } else {
        failureOutcome = 'failed';
        failureCode = 'invalid_structured_output';
        await this.#updateModelReadiness('unavailable', failureCode, signal);
      }
    } catch (error) {
      if (signal.aborted) return 'stopped';
      failureOutcome = error instanceof PermanentReviewError ? 'failed' : 'retryable';
      failureCode = error instanceof ReviewAccessDenied ? 'access_denied' : classifyReviewModelError(error);
      if (!(error instanceof ReviewAccessDenied)) await this.#updateModelReadiness('unavailable', failureCode, signal);
    }

    if (signal.aborted) return 'stopped';

    if (job.stage === 'chunk') {
      const base = {
        meetingId: job.meetingId,
        closureId: job.closureId,
        inputRevision: job.inputRevision,
        ordinal: job.ordinal,
        token: job.token,
      };
      const payload: ReviewV2FinishChunk = generatedOutput?.success
        ? { ...base, outcome: 'completed', output: generatedOutput.data }
        : { ...base, outcome: failureOutcome, ...(failureCode ? { failureCode } : {}) };
      return await this.#clientV2!.finishChunkV2(payload, signal) ? 'finished' : 'stale';
    }

    const base = {
      meetingId: job.meetingId,
      closureId: job.closureId,
      inputRevision: job.inputRevision,
      token: job.token,
    };
    const payload: ReviewV2FinishSynthesis = generatedOutput?.success
      ? { ...base, outcome: 'completed', output: generatedOutput.data }
      : { ...base, outcome: failureOutcome, ...(failureCode ? { failureCode } : {}) };
    return await this.#clientV2!.finishSynthesisV2(payload, signal) ? 'finished' : 'stale';
  }

  async runOnce(signal: AbortSignal = new AbortController().signal): Promise<IterationResult> {
    if (signal.aborted) return 'stopped';
    if (this.#busy || this.#generating) return 'idle';
    this.#busy = true;
    try {
      return this.#protocolVersion === 2
        ? await this.#runOnceV2(signal)
        : await this.#runOnceV1(signal);
    } catch (error) {
      if (signal.aborted) return 'stopped';
      throw error;
    } finally {
      this.#busy = false;
    }
  }

  async run(signal: AbortSignal, runPractice?: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const baseBackoffMs = Math.min(this.#idlePollMs, MAX_BACKOFF_MS);
    let backoffMs = baseBackoffMs;
    while (!signal.aborted) {
      let delayMs = this.#idlePollMs;
      // Keep the existing one-model-request concurrency limit. Practice failure cannot stop evidence reviews.
      if (runPractice) await runPractice(signal).catch(() => undefined);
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

export function createReviewWorker(options: Omit<EvidenceReviewWorkerV2Options, 'protocolVersion'>): EvidenceReviewWorker {
  return new EvidenceReviewWorker({ ...options, protocolVersion: 2 });
}
