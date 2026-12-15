import { z } from 'zod';
import type { ReviewFetch } from './direct-http.js';
import { practiceClaim, type ClaimedPracticeJob, type PracticeFinish, type PracticeIdentity, type PracticeLease }
  from './practice-contracts.js';

// Core leases a job for 60 seconds. Allow time for both requests and local processing.
const REQUEST_TIMEOUT_MS = 4_000;
const CLAIM_BYTES = 200_000;
const CLAIM_V2_BYTES = 1_500_000;
const PRACTICE_CLAIM_BYTES = 220_000;
const FINISH_RESPONSE_BYTES = 1_024;
const MAX_SOURCE_CHARS = 24_000;
const MAX_EVENTS = 100;
const MAX_EVENT_CHARS = 1_500;
const MAX_CHUNKS_BUDGET = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = z.string().length(36).regex(UUID);
const lowercaseUuid = uuid.refine((id) => id === id.toLowerCase());
const count = z.number().int().nonnegative();
const safeErrorCode = z.string().max(64).regex(/^[a-z][a-z0-9_.-]{0,63}$/);

const nonblankText = (max: number) => z.string().min(1).max(max)
  .refine((text) => text.trim().length > 0 && !/\p{Surrogate}/u.test(text) && !text.includes('\0'));

// Bound array lengths before validating members of an arbitrary adapter response.
const boundedArray = (min: number, max: number) =>
  z.custom<unknown[]>((value) => Array.isArray(value) && value.length >= min && value.length <= max);

const evidenceRefInput = z.strictObject({
  eventId: lowercaseUuid,
  quote: nonblankText(500),
});

const storedEvidenceRef = z.object({
  eventId: lowercaseUuid,
  quote: nonblankText(500),
  turnId: uuid.nullable().optional(),
  offsetMs: count.nullable().optional(),
  segmentOffset: count.optional(),
});

export const reviewItems = boundedArray(0, 20).pipe(z.array(z.strictObject({
  kind: z.enum(['topic', 'observation', 'recommendation']),
  text: nonblankText(1000),
  evidence: boundedArray(1, 4).pipe(z.array(evidenceRefInput)),
})));

const questionCoverageStatus = z.enum([
  'answered',
  'partial',
  'interrupted',
  'unanswered_in_recording',
  'unclear_attribution',
]);

export const reviewV2Output = z.strictObject({
  items: reviewItems,
  questionCoverage: boundedArray(0, 20).pipe(z.array(z.strictObject({
    question: nonblankText(1000),
    status: questionCoverageStatus,
    summary: nonblankText(1000),
    evidence: boundedArray(1, 4).pipe(z.array(evidenceRefInput)),
  }))),
  observedGaps: boundedArray(0, 20).pipe(z.array(z.strictObject({
    topic: nonblankText(200),
    gap: nonblankText(1000),
    evidence: boundedArray(1, 4).pipe(z.array(evidenceRefInput)),
  }))),
  practiceTopics: boundedArray(0, 20).pipe(z.array(z.strictObject({
    topic: nonblankText(200),
    priority: z.enum(['high', 'medium', 'low']),
    recommendation: nonblankText(1000),
    evidence: boundedArray(1, 4).pipe(z.array(evidenceRefInput)),
  }))),
});

export type ReviewV2Output = z.output<typeof reviewV2Output>;

const storedReviewV2Output = z.object({
  items: boundedArray(0, 20).pipe(z.array(z.object({
    kind: z.enum(['topic', 'observation', 'recommendation']),
    text: nonblankText(1000),
    evidence: boundedArray(1, 4).pipe(z.array(storedEvidenceRef)),
  }))),
  questionCoverage: boundedArray(0, 20).pipe(z.array(z.object({
    question: nonblankText(1000),
    status: questionCoverageStatus,
    summary: nonblankText(1000),
    evidence: boundedArray(1, 4).pipe(z.array(storedEvidenceRef)),
  }))),
  observedGaps: boundedArray(0, 20).pipe(z.array(z.object({
    topic: nonblankText(200),
    gap: nonblankText(1000),
    evidence: boundedArray(1, 4).pipe(z.array(storedEvidenceRef)),
  }))),
  practiceTopics: boundedArray(0, 20).pipe(z.array(z.object({
    topic: nonblankText(200),
    priority: z.enum(['high', 'medium', 'low']),
    recommendation: nonblankText(1000),
    evidence: boundedArray(1, 4).pipe(z.array(storedEvidenceRef)),
  }))),
});

const claimSchema = z.object({
  job: z.object({
    meetingId: uuid,
    token: uuid,
    reviewVersion: z.literal(1),
    authorizationRequired: z.literal(true).optional(),
    coverage: z.object({
      storedEventsAtLeast: count.max(MAX_EVENTS + 1),
      includedEvents: count.max(MAX_EVENTS),
      truncated: z.boolean(),
      deliveryConfirmed: z.literal(false),
    }),
    events: z.array(z.object({
      eventId: uuid,
      type: z.enum(['utterance', 'request', 'answer']),
      // PostgreSQL counts Unicode code points, not UTF-16 units, for per-event truncation.
      text: z.string().min(1).max(MAX_EVENT_CHARS * 2).refine((text) => Array.from(text).length <= MAX_EVENT_CHARS),
      // Historical rows may have unrecognized attribution; do not forward it as text.
      lane: z.enum(['me', 'them']).nullable().catch(null),
      outcome: z.enum(['done', 'cut', 'cancelled', 'superseded', 'failed']).nullable().catch(null),
      turnId: uuid.nullable(),
      offsetMs: count.nullable(),
    })).max(MAX_EVENTS),
  }).refine(({ events, coverage }) => events.length === coverage.includedEvents &&
    events.length <= coverage.storedEventsAtLeast &&
    events.reduce((total, event) => total + event.text.length, 0) <= MAX_SOURCE_CHARS).nullable(),
});

const claimedChunkV2Schema = z.object({
  reviewVersion: z.literal(2),
  stage: z.literal('chunk'),
  authorizationRequired: z.literal(true).optional(),
  meetingId: uuid,
  closureId: z.string().min(1).max(128),
  inputRevision: z.string().regex(/^\d+$/),
  token: uuid,
  ordinal: count.max(MAX_CHUNKS_BUDGET - 1),
  plannedChunks: count.min(1),
  budgetChunks: count.min(1).max(MAX_CHUNKS_BUDGET),
  chunk: z.object({
    ordinal: count.max(MAX_CHUNKS_BUDGET - 1),
    eventCount: count.max(MAX_EVENTS),
    segmentCount: count.max(MAX_EVENTS * 4),
    startSegmentOffset: count,
    endSegmentOffset: count,
  }),
  coverage: z.object({
    totalEligibleEvents: count,
    excludedEvents: count,
    totalSegments: count,
    plannedChunks: count.min(1),
    completedChunks: count,
    deliveryConfirmed: z.literal(false),
  }),
  segments: z.array(z.object({
    eventId: lowercaseUuid,
    type: z.enum(['utterance', 'request', 'answer']),
    text: z.string().min(1).max(MAX_EVENT_CHARS * 2).refine((text) => Array.from(text).length <= MAX_EVENT_CHARS),
    lane: z.enum(['me', 'them']).nullable().catch(null),
    outcome: z.enum(['done', 'cut', 'cancelled', 'superseded', 'failed']).nullable().catch(null),
    turnId: uuid.nullable(),
    offsetMs: count.nullable(),
    segmentOffset: count,
    segmentEndOffset: count,
    totalCodePoints: count.min(1),
    segmentIndex: count,
    segmentCount: count.min(1),
  })).max(MAX_EVENTS * 4),
}).refine(({ segments, chunk }) => {
  const uniqueEvents = new Set(segments.map((s) => s.eventId));
  const totalChars = segments.reduce((sum, s) => sum + s.text.length, 0);
  return uniqueEvents.size <= MAX_EVENTS && totalChars <= MAX_SOURCE_CHARS && segments.length === chunk.segmentCount;
});

const claimedSynthesisV2Schema = z.object({
  reviewVersion: z.literal(2),
  stage: z.literal('synthesis'),
  authorizationRequired: z.literal(true).optional(),
  meetingId: uuid,
  closureId: z.string().min(1).max(128),
  inputRevision: z.string().regex(/^\d+$/),
  token: uuid,
  coverage: z.object({
    totalEligibleEvents: count,
    excludedEvents: count,
    coveredEvents: count,
    coveredSegments: count,
    totalSegments: count,
    plannedChunks: count.min(1),
    completedChunks: count.min(1),
    budgetChunks: count.min(1),
    partial: z.boolean(),
    complete: z.boolean(),
    deliveryConfirmed: z.literal(false),
  }),
  chunks: boundedArray(1, MAX_CHUNKS_BUDGET).pipe(z.array(z.object({
    ordinal: count.max(MAX_CHUNKS_BUDGET - 1),
    eventCount: count,
    segmentCount: count,
    result: storedReviewV2Output,
  }))),
});

const claimV2Schema = z.object({
  job: z.discriminatedUnion('stage', [claimedChunkV2Schema, claimedSynthesisV2Schema]).nullable(),
});

export type ClaimedReview = NonNullable<z.infer<typeof claimSchema>['job']>;
export type ReviewInput = Pick<ClaimedReview, 'reviewVersion' | 'events' | 'coverage'>;

export type ClaimedChunkReviewV2 = z.infer<typeof claimedChunkV2Schema>;
export type ClaimedSynthesisReviewV2 = z.infer<typeof claimedSynthesisV2Schema>;
export type ClaimedReviewV2 = ClaimedChunkReviewV2 | ClaimedSynthesisReviewV2;

export type ReviewChunkInputV2 = Pick<ClaimedChunkReviewV2, 'reviewVersion' | 'stage' | 'ordinal' | 'plannedChunks' | 'budgetChunks' | 'chunk' | 'coverage' | 'segments'>;
export type ReviewSynthesisInputV2 = Pick<ClaimedSynthesisReviewV2, 'reviewVersion' | 'stage' | 'coverage' | 'chunks'>;
export type ReviewInputV2 = ReviewChunkInputV2 | ReviewSynthesisInputV2;

export type ReviewFinish = Pick<ClaimedReview, 'meetingId' | 'token'> & (
  { outcome: 'completed'; items: z.output<typeof reviewItems> } | { outcome: 'retryable' | 'failed' }
);

export type ReviewV2FinishChunk = Pick<ClaimedChunkReviewV2, 'meetingId' | 'closureId' | 'inputRevision' | 'ordinal' | 'token'> & (
  { outcome: 'completed'; output: ReviewV2Output }
  | { outcome: 'retryable' | 'failed'; failureCode?: string }
);

export type ReviewV2FinishSynthesis = Pick<ClaimedSynthesisReviewV2, 'meetingId' | 'closureId' | 'inputRevision' | 'token'> & (
  { outcome: 'completed'; output: ReviewV2Output }
  | { outcome: 'retryable' | 'failed'; failureCode?: string }
);

export type ReviewWorkerModelStatus = 'verified' | 'unknown' | 'unavailable';

export interface ReviewWorkerHeartbeat {
  workerId: string;
  protocolVersion: 1 | 2;
  modelStatus: ReviewWorkerModelStatus;
  lastError?: string | null;
}

const heartbeatSchema = z.strictObject({
  workerId: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/),
  protocolVersion: z.union([z.literal(1), z.literal(2)]),
  modelStatus: z.enum(['verified', 'unknown', 'unavailable']),
  lastError: safeErrorCode.nullable().optional(),
});

export interface ReviewWorkerIdentity {
  modelKey: string;
  provider: string;
  modelName: string;
}

type ReviewLease = { meetingId: string; token: string };
export interface ReviewModelUsage { inputTokens: number; outputTokens: number }
export type AuthorizeReviewModelCall = (callIndex: number, signal: AbortSignal, usage?: ReviewModelUsage) => Promise<string | null>;
type ReviewAuthorizationApi = {
  authorizeCall?(lease: ReviewLease, callIndex: number, signal: AbortSignal, usage?: ReviewModelUsage): Promise<string | null>;
};

export interface ReviewWorkerApi extends ReviewAuthorizationApi {
  claim(signal: AbortSignal): Promise<ClaimedReview | null>;
  finish(input: ReviewFinish, signal: AbortSignal): Promise<boolean>;
}

export interface ReviewWorkerV2Api extends ReviewAuthorizationApi {
  claimV2(signal: AbortSignal): Promise<ClaimedReviewV2 | null>;
  finishChunkV2(input: ReviewV2FinishChunk, signal: AbortSignal): Promise<boolean>;
  finishSynthesisV2(input: ReviewV2FinishSynthesis, signal: AbortSignal): Promise<boolean>;
  heartbeat(input: ReviewWorkerHeartbeat, signal: AbortSignal): Promise<boolean>;
}

export async function withDeadline<T>(signal: AbortSignal, timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const timeout = new AbortController();
  const operationSignal = AbortSignal.any([signal, timeout.signal]);
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(operationSignal.reason);
    operationSignal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([aborted, run(operationSignal)]);
  } finally {
    clearTimeout(timer);
    operationSignal.removeEventListener('abort', onAbort);
  }
}

async function readJson(response: Pick<Response, 'body'>, maxBytes: number, signal: AbortSignal): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let body = '';
    let bytes = 0;
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) throw new Error();
      body += decoder.decode(chunk.value, { stream: true });
    }
    signal.throwIfAborted();
    return JSON.parse(body + decoder.decode()) as unknown;
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

interface ReviewWorkerClientOptions {
  coreUrl: string;
  secret: string;
  fetch?: ReviewFetch;
  reviewIdentity?: ReviewWorkerIdentity;
}

export class ReviewWorkerClient implements ReviewWorkerApi, ReviewWorkerV2Api {
  readonly #coreOrigin: string;
  readonly #secret: string;
  readonly #fetch: ReviewFetch;
  readonly #reviewIdentity?: ReviewWorkerIdentity;

  constructor(options: ReviewWorkerClientOptions) {
    const core = URL.parse(options.coreUrl);
    const allowedPlainHttp = core && ['127.0.0.1', '[::1]', 'localhost', 'core'].includes(core.hostname);
    if (!core || core.username || core.password || core.pathname !== '/' || /[@?#]/.test(options.coreUrl) ||
        (core.protocol !== 'https:' && !(core.protocol === 'http:' && allowedPlainHttp)) ||
        !/^[\x21-\x7e]+$/.test(options.secret)) {
      throw new Error('Invalid Core review worker configuration');
    }
    this.#coreOrigin = core.origin;
    this.#secret = options.secret;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#reviewIdentity = options.reviewIdentity;
  }

  async claim(signal: AbortSignal): Promise<ClaimedReview | null> {
    return (await this.#post('claim', { identity: this.#reviewIdentity }, claimSchema, CLAIM_BYTES, signal)).job;
  }

  async authorizeCall(lease: ReviewLease, callIndex: number, signal: AbortSignal, usage?: ReviewModelUsage): Promise<string | null> {
    if (!this.#reviewIdentity) return null;
    const schema = z.object({ permitUntil: z.iso.datetime().nullable() });
    const input = { ...lease, callIndex, identity: this.#reviewIdentity, usage };
    return (await this.#post('authorize', input, schema, FINISH_RESPONSE_BYTES, signal)).permitUntil;
  }

  async finish(input: ReviewFinish, signal: AbortSignal): Promise<boolean> {
    const schema = z.object({ accepted: z.boolean() });
    return (await this.#post('finish', input, schema, FINISH_RESPONSE_BYTES, signal)).accepted;
  }

  async claimV2(signal: AbortSignal): Promise<ClaimedReviewV2 | null> {
    return (await this.#post('v2/claim', { identity: this.#reviewIdentity }, claimV2Schema, CLAIM_V2_BYTES, signal)).job;
  }

  async finishChunkV2(input: ReviewV2FinishChunk, signal: AbortSignal): Promise<boolean> {
    const schema = z.object({ accepted: z.boolean() });
    return (await this.#post('v2/finish-chunk', input, schema, FINISH_RESPONSE_BYTES, signal)).accepted;
  }

  async finishSynthesisV2(input: ReviewV2FinishSynthesis, signal: AbortSignal): Promise<boolean> {
    const schema = z.object({ accepted: z.boolean() });
    return (await this.#post('v2/finish-synthesis', input, schema, FINISH_RESPONSE_BYTES, signal)).accepted;
  }

  async heartbeat(input: ReviewWorkerHeartbeat, signal: AbortSignal): Promise<boolean> {
    const validated = heartbeatSchema.parse(input);
    const schema = z.object({ ok: z.boolean() });
    return (await this.#post('heartbeat', validated, schema, FINISH_RESPONSE_BYTES, signal)).ok;
  }

  async claimPractice(identity: PracticeIdentity, signal: AbortSignal): Promise<ClaimedPracticeJob | null> {
    return (await this.#post('practice/claim', identity, practiceClaim, PRACTICE_CLAIM_BYTES, signal)).job;
  }

  async authorizePractice(lease: PracticeLease, signal: AbortSignal): Promise<boolean> {
    return (await this.#post('practice/authorize', lease, z.object({ accepted: z.boolean() }),
      FINISH_RESPONSE_BYTES, signal)).accepted;
  }

  async finishPractice(finish: PracticeFinish, signal: AbortSignal): Promise<boolean> {
    return (await this.#post('practice/finish', finish, z.object({ accepted: z.boolean() }),
      FINISH_RESPONSE_BYTES, signal)).accepted;
  }

  async #post<T>(
    route: 'claim' | 'authorize' | 'finish' | 'v2/claim' | 'v2/finish-chunk' | 'v2/finish-synthesis' | 'heartbeat'
      | 'practice/claim' | 'practice/authorize' | 'practice/finish',
    input: object,
    schema: z.ZodType<T>,
    limit: number,
    signal: AbortSignal,
  ): Promise<T> {
    try {
      return await withDeadline(signal, REQUEST_TIMEOUT_MS, async (requestSignal) => {
        const response = await this.#fetch(`${this.#coreOrigin}/internal/review-worker/${route}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-review-worker-secret': this.#secret },
          body: JSON.stringify(input),
          redirect: 'error',
          credentials: 'omit',
          cache: 'no-store',
          signal: requestSignal,
        });
        if (!response.ok || requestSignal.aborted) {
          void response.body?.cancel().catch(() => undefined);
          throw new Error();
        }
        return schema.parse(await readJson(response, limit, requestSignal));
      });
    } catch {
      // Never emit transport errors, causes, HTTP bodies, or validation diagnostics.
      throw new Error('Core review worker request failed');
    }
  }
}
