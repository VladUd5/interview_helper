import { z } from 'zod';
import type { ReviewFetch } from './direct-http.js';

// Core leases a job for 60 seconds. Allow time for both requests and local processing.
const REQUEST_TIMEOUT_MS = 4_000;
const CLAIM_BYTES = 200_000;
const FINISH_RESPONSE_BYTES = 1_024;
const MAX_SOURCE_CHARS = 24_000;
const MAX_EVENTS = 100;
const MAX_EVENT_CHARS = 1_500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = z.string().length(36).regex(UUID);
const count = z.number().int().nonnegative();

const claimSchema = z.object({
  job: z.object({
    meetingId: uuid,
    token: uuid,
    reviewVersion: z.literal(1),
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

export type ClaimedReview = NonNullable<z.infer<typeof claimSchema>['job']>;
export type ReviewInput = Pick<ClaimedReview, 'reviewVersion' | 'events' | 'coverage'>;

const nonblankText = (max: number) => z.string().min(1).max(max)
  .refine((text) => text.trim().length > 0 && !/\p{Surrogate}/u.test(text) && !text.includes('\0'));

// Bound array lengths before validating members of an arbitrary adapter response.
const boundedArray = (min: number, max: number) =>
  z.custom<unknown[]>((value) => Array.isArray(value) && value.length >= min && value.length <= max);

export const reviewItems = boundedArray(0, 20).pipe(z.array(z.strictObject({
  kind: z.enum(['topic', 'observation', 'recommendation']),
  text: nonblankText(1000),
  evidence: boundedArray(1, 4).pipe(z.array(z.strictObject({
    eventId: uuid.refine((id) => id === id.toLowerCase()),
    quote: nonblankText(500),
  }))),
})));

export type ReviewFinish = Pick<ClaimedReview, 'meetingId' | 'token'> & (
  { outcome: 'completed'; items: z.output<typeof reviewItems> } | { outcome: 'retryable' | 'failed' }
);

export interface ReviewWorkerApi {
  claim(signal: AbortSignal): Promise<ClaimedReview | null>;
  finish(input: ReviewFinish, signal: AbortSignal): Promise<boolean>;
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
}

export class ReviewWorkerClient implements ReviewWorkerApi {
  readonly #coreOrigin: string;
  readonly #secret: string;
  readonly #fetch: ReviewFetch;

  constructor(options: ReviewWorkerClientOptions) {
    const core = URL.parse(options.coreUrl);
    const loopback = core && ['127.0.0.1', '[::1]', 'localhost'].includes(core.hostname);
    if (!core || core.username || core.password || core.pathname !== '/' || /[@?#]/.test(options.coreUrl) ||
        (core.protocol !== 'https:' && !(core.protocol === 'http:' && loopback)) ||
        !/^[\x21-\x7e]+$/.test(options.secret)) {
      throw new Error('Invalid Core review worker configuration');
    }
    this.#coreOrigin = core.origin;
    this.#secret = options.secret;
    this.#fetch = options.fetch ?? globalThis.fetch;
  }

  async claim(signal: AbortSignal): Promise<ClaimedReview | null> {
    return (await this.#post('claim', {}, claimSchema, CLAIM_BYTES, signal)).job;
  }

  async finish(input: ReviewFinish, signal: AbortSignal): Promise<boolean> {
    const schema = z.object({ accepted: z.boolean() });
    return (await this.#post('finish', input, schema, FINISH_RESPONSE_BYTES, signal)).accepted;
  }

  async #post<T>(route: 'claim' | 'finish', input: object, schema: z.ZodType<T>, limit: number,
    signal: AbortSignal): Promise<T> {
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
