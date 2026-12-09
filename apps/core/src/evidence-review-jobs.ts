import { randomUUID } from 'node:crypto';
import { CoreError } from '@ia/shared';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { Db } from './db.js';
import { isUuid } from './ids.js';
import {
  MAX_SEGMENT_CODE_POINTS,
  collectReferencedEventIds,
  splitTextIntoSegments,
  validateReviewItems,
  validateReviewV2Output,
  type ReviewEvidenceEvent,
  type ReviewEvidenceSegment,
  type ValidatedReviewV2Output,
} from './review-evidence.js';
import {
  getReviewWorkerHealth,
  sanitizeReviewWorkerError,
  type ReviewWorkerHealthSummary,
  type ReviewWorkerModelStatus,
} from './review-worker-health.js';

export const REVIEW_VERSION_V1 = 1;
export const REVIEW_VERSION_V2 = 2;
export const MAX_CHUNK_EVENTS = 100;
export const MAX_EVENT_CHARS = MAX_SEGMENT_CODE_POINTS;
export const MAX_CHUNK_CHARS = 24_000;
export const DEFAULT_MAX_CHUNKS_BUDGET = 20;
export const MAX_CHUNKS_BUDGET_LIMIT = 200;
const PLAN_PAGE_SIZE = 200;
const QUIET_SECONDS = 5;
const LEASE_SECONDS = 60;
const MAX_ATTEMPTS = 3;
const RETRY_SECONDS = 5;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_RATE_LIMIT_MAX_REQUESTS = 10;
const MAX_RATE_LIMIT_OWNERS = 4_096;

const VALID_OUTCOMES = new Set(['done', 'cut', 'cancelled', 'superseded', 'failed']);

type Scope = { userId: string; meetingId: string };
type QueryDb = Pick<Db, 'query'>;

export type ProcessingStage = 'legacy' | 'queued' | 'chunking' | 'synthesizing' | 'partial' | 'ready' | 'failed';

type LegacyCoverage = {
  storedEventsAtLeast: number;
  includedEvents: number;
  truncated: boolean;
  deliveryConfirmed: false;
  reviewVersion?: 1;
  legacy?: true;
  partial?: true;
  complete?: false;
};

export interface ReviewV2Coverage {
  totalEligibleEvents: number;
  coveredEvents: number;
  excludedEvents: number;
  plannedChunks: number;
  completedChunks: number;
  coveredSegments: number;
  totalSegments: number;
  maxChunksBudget: number;
  complete: boolean;
  partial: boolean;
  deliveryConfirmed: false;
  reviewVersion: 2;
  legacy: false;
  // Backward-compatible summary aliases
  storedEventsAtLeast: number;
  includedEvents: number;
  truncated: boolean;
}

export interface ReviewV2Progress {
  totalEligibleEvents: number;
  excludedEvents: number;
  coveredEvents: number;
  coveredSegments: number;
  totalSegments: number;
  plannedChunks: number;
  completedChunks: number;
  maxChunksBudget: number;
}

export interface ReviewV2ChunkSummary {
  ordinal: number;
  eventCount: number;
  segmentCount: number;
  itemsCount: number;
}

type ReadyV1 = {
  state: 'ready';
  meetingId: string;
  closureId: string;
  inputRevision: string;
  reviewVersion: 1;
  legacy?: true;
  coverage: LegacyCoverage;
  items: NonNullable<ReturnType<typeof validateReviewItems>>;
};

export interface ReadyOrPartialV2 extends ValidatedReviewV2Output {
  state: 'ready' | 'partial';
  meetingId: string;
  closureId: string;
  inputRevision: string;
  reviewVersion: 2;
  legacy: false;
  canContinue: boolean;
  coverage: ReviewV2Coverage;
  chunkSummaries: ReviewV2ChunkSummary[];
}

export type ReviewStatusV2Pending = {
  state: 'pending';
  reviewVersion: 2;
  processingStage: ProcessingStage;
  workerOnline: boolean;
  modelReady: boolean;
  modelStatus: ReviewWorkerModelStatus;
  progress: ReviewV2Progress;
};

export type ReviewStatusV2Failed = {
  state: 'failed';
  reviewVersion: 2;
  processingStage: 'failed';
  failureCode: string;
  progress: ReviewV2Progress;
};

export type ReviewStatus =
  | { state: 'not_applicable' | 'unavailable' | 'missing' | 'pending' | 'outdated' | 'empty' | 'failed' }
  | { state: 'empty'; excludedEvents: number }
  | { state: 'worker_unavailable'; workerHealth: ReviewWorkerHealthSummary }
  | { state: 'rate_limited'; retryAfterSeconds: number }
  | ReviewStatusV2Pending
  | ReviewStatusV2Failed
  | ReadyV1
  | ReadyOrPartialV2;

export interface RequestEvidenceReviewOptions {
  version?: 1 | 2;
  continuePartial?: boolean;
  maxChunksBudget?: number;
  additionalChunks?: number;
  requireWorkerOnline?: boolean;
  heartbeatTtlSeconds?: number;
  rateLimitMaxRequests?: number;
  rateLimitWindowMs?: number;
  bypassRateLimit?: boolean;
  nowMs?: number;
}

export interface ReadEvidenceReviewOptions {
  heartbeatTtlSeconds?: number;
}

export interface ClaimEvidenceReviewV2Options {
  quietSeconds?: number;
}

interface OwnerStateRow {
  state: 'active' | 'closed';
  closed_at: string;
  revision: string;
  job_state: 'pending' | 'partial' | 'ready' | 'failed' | null;
  review_version: number | null;
  processing_stage: ProcessingStage | null;
  total_eligible_events: number | null;
  excluded_events: number | null;
  planned_chunks: number | null;
  completed_chunks: number | null;
  covered_events: number | null;
  covered_segments: number | null;
  total_segments: number | null;
  max_chunks_budget: number | null;
  failure_code: string | null;
  current: boolean;
  expired: boolean;
  has_failed_chunk: boolean;
  failed_chunk_code: string | null;
  result: ReadyV1 | ReadyOrPartialV2 | null;
}

interface PlannedChunk {
  ordinal: number;
  startAt: string;
  startEventId: string;
  startSegmentOffset: number;
  endAt: string;
  endEventId: string;
  endSegmentOffset: number;
  eventCount: number;
  segmentCount: number;
}

interface ChunkBoundaryRow {
  ordinal: number;
  start_at: string;
  start_event_id: string;
  start_segment_offset: number;
  end_at: string;
  end_event_id: string;
  end_segment_offset: number;
  event_count: number;
  segment_count: number;
  state: 'pending' | 'processing' | 'ready' | 'failed';
  result?: ValidatedReviewV2Output | null;
}

export interface ClaimedChunkJobV2 {
  reviewVersion: 2;
  stage: 'chunk';
  meetingId: string;
  closureId: string;
  inputRevision: string;
  token: string;
  ordinal: number;
  plannedChunks: number;
  budgetChunks: number;
  chunk: {
    ordinal: number;
    eventCount: number;
    segmentCount: number;
    startSegmentOffset: number;
    endSegmentOffset: number;
  };
  coverage: {
    totalEligibleEvents: number;
    excludedEvents: number;
    totalSegments: number;
    plannedChunks: number;
    completedChunks: number;
    deliveryConfirmed: false;
  };
  segments: ReviewEvidenceSegment[];
}

export interface ClaimedSynthesisJobV2 {
  reviewVersion: 2;
  stage: 'synthesis';
  meetingId: string;
  closureId: string;
  inputRevision: string;
  token: string;
  coverage: {
    totalEligibleEvents: number;
    excludedEvents: number;
    coveredEvents: number;
    coveredSegments: number;
    totalSegments: number;
    plannedChunks: number;
    completedChunks: number;
    budgetChunks: number;
    partial: boolean;
    complete: boolean;
    deliveryConfirmed: false;
  };
  chunks: Array<{
    ordinal: number;
    eventCount: number;
    segmentCount: number;
    result: ValidatedReviewV2Output;
  }>;
}

export type ClaimedJobV2 = ClaimedChunkJobV2 | ClaimedSynthesisJobV2;

const uuidSchema = z.string().refine(isUuid, 'must be a uuid');
const revisionSchema = z.string().regex(/^\d+$/);
const safeFailureCodeSchema = z.string().max(64).optional();

export const finishEvidenceReviewChunkSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    meetingId: uuidSchema,
    closureId: z.string().min(1).max(128),
    inputRevision: revisionSchema,
    ordinal: z.number().int().min(0).max(MAX_CHUNKS_BUDGET_LIMIT - 1),
    token: uuidSchema,
    outcome: z.literal('completed'),
    output: z.unknown(),
  }),
  z.strictObject({
    meetingId: uuidSchema,
    closureId: z.string().min(1).max(128),
    inputRevision: revisionSchema,
    ordinal: z.number().int().min(0).max(MAX_CHUNKS_BUDGET_LIMIT - 1),
    token: uuidSchema,
    outcome: z.literal('retryable'),
    failureCode: safeFailureCodeSchema,
  }),
  z.strictObject({
    meetingId: uuidSchema,
    closureId: z.string().min(1).max(128),
    inputRevision: revisionSchema,
    ordinal: z.number().int().min(0).max(MAX_CHUNKS_BUDGET_LIMIT - 1),
    token: uuidSchema,
    outcome: z.literal('failed'),
    failureCode: safeFailureCodeSchema,
  }),
]);

export const finishEvidenceReviewSynthesisSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    meetingId: uuidSchema,
    closureId: z.string().min(1).max(128),
    inputRevision: revisionSchema,
    token: uuidSchema,
    outcome: z.literal('completed'),
    output: z.unknown(),
  }),
  z.strictObject({
    meetingId: uuidSchema,
    closureId: z.string().min(1).max(128),
    inputRevision: revisionSchema,
    token: uuidSchema,
    outcome: z.literal('retryable'),
    failureCode: safeFailureCodeSchema,
  }),
  z.strictObject({
    meetingId: uuidSchema,
    closureId: z.string().min(1).max(128),
    inputRevision: revisionSchema,
    token: uuidSchema,
    outcome: z.literal('failed'),
    failureCode: safeFailureCodeSchema,
  }),
]);

export type FinishEvidenceReviewChunkInput = z.infer<typeof finishEvidenceReviewChunkSchema>;
export type FinishEvidenceReviewSynthesisInput = z.infer<typeof finishEvidenceReviewSynthesisSchema>;

// Bounded per-owner sliding-window rate limiter for new/continued review requests.
const ownerRequestLog = new Map<string, number[]>();

export function resetEvidenceReviewRateLimits(): void {
  ownerRequestLog.clear();
}

function checkAndConsumeRateLimit(
  userId: string,
  nowMs: number,
  maxRequests: number,
  windowMs: number,
): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
  const cutoff = nowMs - windowMs;
  const existing = ownerRequestLog.get(userId)?.filter((ts) => ts > cutoff) ?? [];
  if (existing.length >= maxRequests) {
    ownerRequestLog.set(userId, existing);
    const oldest = existing[0] ?? nowMs;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));
    return { allowed: false, retryAfterSeconds };
  }
  existing.push(nowMs);
  if (!ownerRequestLog.has(userId) && ownerRequestLog.size >= MAX_RATE_LIMIT_OWNERS) {
    const oldestKey = ownerRequestLog.keys().next().value;
    if (oldestKey !== undefined) ownerRequestLog.delete(oldestKey);
  }
  ownerRequestLog.set(userId, existing);
  return { allowed: true };
}

async function transaction<T>(db: Db, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query('begin');
    const result = await run(client);
    await client.query('commit');
    return result;
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function ownerState(db: QueryDb, a: Scope): Promise<OwnerStateRow> {
  const { rows: [row] } = await db.query<OwnerStateRow>(
    `select m.state, m.ended_at::text as closed_at, m.evidence_revision::text as revision,
       j.state as job_state, j.review_version, j.processing_stage,
       j.total_eligible_events, j.excluded_events, j.planned_chunks, j.completed_chunks,
       j.covered_events, j.covered_segments, j.total_segments, j.max_chunks_budget,
       j.failure_code,
       j.closed_at = m.ended_at and j.input_revision = m.evidence_revision as current,
       j.attempts >= $3 and j.lease_until <= clock_timestamp() as expired,
       exists(
         select 1 from evidence_review_chunks c
         where c.meeting_id = j.meeting_id and c.closed_at = j.closed_at
           and c.input_revision = j.input_revision and c.review_version = 2
           and c.ordinal < j.max_chunks_budget
           and (c.state = 'failed' or (c.state = 'processing' and c.attempts >= $3 and c.lease_until <= clock_timestamp()))
       ) as has_failed_chunk,
       (
         select c.failure_code from evidence_review_chunks c
         where c.meeting_id = j.meeting_id and c.closed_at = j.closed_at
           and c.input_revision = j.input_revision and c.review_version = 2
           and c.ordinal < j.max_chunks_budget
           and (c.state = 'failed' or (c.state = 'processing' and c.attempts >= $3 and c.lease_until <= clock_timestamp()))
         order by c.ordinal asc limit 1
       ) as failed_chunk_code,
       j.result
     from meetings m left join evidence_review_jobs j on j.meeting_id = m.id
     where m.id = $1 and m.user_id = $2`,
    [a.meetingId, a.userId, MAX_ATTEMPTS],
  );
  if (!row) throw new CoreError('not_found');
  return row;
}

function progressFromRow(row: OwnerStateRow): ReviewV2Progress {
  return {
    totalEligibleEvents: row.total_eligible_events ?? 0,
    excludedEvents: row.excluded_events ?? 0,
    coveredEvents: row.covered_events ?? 0,
    coveredSegments: row.covered_segments ?? 0,
    totalSegments: row.total_segments ?? 0,
    plannedChunks: row.planned_chunks ?? 0,
    completedChunks: row.completed_chunks ?? 0,
    maxChunksBudget: row.max_chunks_budget ?? DEFAULT_MAX_CHUNKS_BUDGET,
  };
}

function normalizeLegacyResult(result: ReadyV1): ReadyV1 {
  return {
    ...result,
    reviewVersion: 1,
    legacy: true,
    coverage: {
      ...result.coverage,
      reviewVersion: 1,
      legacy: true,
      partial: true,
      complete: false,
    },
  };
}

async function publicState(
  db: QueryDb,
  row: OwnerStateRow,
  enabled: boolean,
  options?: ReadEvidenceReviewOptions,
): Promise<ReviewStatus> {
  if (row.state !== 'closed') return { state: 'not_applicable' };
  if (!row.job_state) return { state: enabled ? 'missing' : 'unavailable' };
  if (!row.current) return { state: 'outdated' };

  if (row.review_version === REVIEW_VERSION_V2) {
    if ((row.job_state === 'ready' || row.job_state === 'partial') && row.result && row.result.reviewVersion === 2) {
      return row.result;
    }
    if (row.job_state === 'failed' || row.expired || row.has_failed_chunk) {
      return {
        state: 'failed',
        reviewVersion: 2,
        processingStage: 'failed',
        failureCode: row.failure_code ?? row.failed_chunk_code ?? (row.expired || row.has_failed_chunk ? 'attempts_exhausted' : 'failed'),
        progress: progressFromRow(row),
      };
    }
    if (!enabled) return { state: 'unavailable' };
    const health = await getReviewWorkerHealth(db, {
      minProtocolVersion: 2,
      ttlSeconds: options?.heartbeatTtlSeconds,
    });
    return {
      state: 'pending',
      reviewVersion: 2,
      processingStage: row.processing_stage ?? 'queued',
      workerOnline: health.compatibleWorkerOnline,
      modelReady: health.modelReady,
      modelStatus: health.modelStatus,
      progress: progressFromRow(row),
    };
  }

  // Legacy v1 job state semantics (preserved for existing clients/tests).
  if (row.result && row.result.reviewVersion === 1) return normalizeLegacyResult(row.result);
  if (row.job_state === 'failed' || row.expired) return { state: 'failed' };
  return { state: enabled ? 'pending' : 'unavailable' };
}

/** Legacy v1 bounded source selector (last 100 events / 24k chars). */
async function sourceV1(db: QueryDb, meetingId: string) {
  type EventWithMetadata = ReviewEvidenceEvent & { lane: string | null; outcome: string | null };
  const { rows } = await db.query<EventWithMetadata & { shortened: boolean }>(
    `select e.id as "eventId", e.type, left(e.payload->>'text', $2) as text,
       e.payload->>'turnId' as "turnId", e.payload->>'lane' as lane, e.payload->>'outcome' as outcome,
       round(extract(epoch from e.at - m.started_at) * 1000)::float8 as "offsetMs",
       length(e.payload->>'text') > $2 as shortened
     from meeting_events e join meetings m on m.id = e.meeting_id
     where e.meeting_id = $1 and e.type in ('utterance', 'request', 'answer')
     order by e.at desc, e.id desc limit $3`,
    [meetingId, MAX_EVENT_CHARS, MAX_CHUNK_EVENTS + 1],
  );
  const events: EventWithMetadata[] = [];
  let chars = 0;
  let shortened = false;
  for (const row of rows.slice(0, MAX_CHUNK_EVENTS)) {
    if (!row.text?.trim()) continue;
    if (chars + row.text.length > MAX_CHUNK_CHARS) break;
    events.push({
      eventId: row.eventId,
      type: row.type,
      text: row.text,
      lane: row.lane,
      outcome: row.outcome,
      turnId: row.turnId && isUuid(row.turnId) ? row.turnId : null,
      offsetMs: Number.isSafeInteger(row.offsetMs) && row.offsetMs !== null && row.offsetMs >= 0 ? row.offsetMs : null,
    });
    chars += row.text.length;
    shortened ||= row.shortened;
  }
  const coverage: LegacyCoverage = {
    storedEventsAtLeast: rows.length,
    includedEvents: events.length,
    truncated: shortened || events.length < rows.length,
    deliveryConfirmed: false,
  };
  return { events: events.reverse(), coverage };
}

/** Plan chronological keyset chunks without storing redundant transcript copies. */
async function planEvidenceReviewChunks(db: QueryDb, meetingId: string): Promise<{
  totalEligibleEvents: number;
  excludedEvents: number;
  totalSegments: number;
  chunks: PlannedChunk[];
}> {
  const { rows: [noiseRow] } = await db.query<{ cnt: number }>(
    `select count(*)::int as cnt
     from meeting_events
     where meeting_id = $1 and type not in ('utterance', 'request', 'answer')`,
    [meetingId],
  );

  let excludedEvents = noiseRow?.cnt ?? 0;
  let totalEligibleEvents = 0;
  let totalSegments = 0;
  const chunks: PlannedChunk[] = [];

  let currentStartAt: string | null = null;
  let currentStartEventId: string | null = null;
  let currentStartSegmentOffset = 0;
  let currentEndAt: string | null = null;
  let currentEndEventId: string | null = null;
  let currentEndSegmentOffset = 0;
  let currentEventIds = new Set<string>();
  let currentSegmentCount = 0;
  let currentChars = 0;

  const flushChunk = () => {
    if (currentStartAt === null || currentStartEventId === null || currentEndAt === null || currentEndEventId === null) {
      return;
    }
    chunks.push({
      ordinal: chunks.length,
      startAt: currentStartAt,
      startEventId: currentStartEventId,
      startSegmentOffset: currentStartSegmentOffset,
      endAt: currentEndAt,
      endEventId: currentEndEventId,
      endSegmentOffset: currentEndSegmentOffset,
      eventCount: currentEventIds.size,
      segmentCount: currentSegmentCount,
    });
    currentStartAt = null;
    currentStartEventId = null;
    currentStartSegmentOffset = 0;
    currentEndAt = null;
    currentEndEventId = null;
    currentEndSegmentOffset = 0;
    currentEventIds = new Set<string>();
    currentSegmentCount = 0;
    currentChars = 0;
  };

  let cursorAt: string | null = null;
  let cursorId: string | null = null;

  for (;;) {
    const page: { rows: Array<{ eventId: string; atMicros: string; text: string | null }> } = await db.query<{
      eventId: string;
      atMicros: string;
      text: string | null;
    }>(
      `select e.id as "eventId",
              (extract(epoch from (e.at - timestamptz 'epoch')) * 1000000)::bigint::text as "atMicros",
              e.payload->>'text' as text
       from meeting_events e
       where e.meeting_id = $1
         and e.type in ('utterance', 'request', 'answer')
         and ($2::bigint is null or (e.at, e.id) > (timestamptz 'epoch' + ($2::bigint * interval '1 microsecond'), $3::uuid))
       order by e.at asc, e.id asc
       limit $4`,
      [meetingId, cursorAt, cursorId, PLAN_PAGE_SIZE],
    );
    const { rows } = page;

    if (rows.length === 0) break;

    for (const row of rows) {
      cursorAt = row.atMicros;
      cursorId = row.eventId;

      if (!row.text || row.text.trim().length === 0) {
        excludedEvents += 1;
        continue;
      }

      const segments = splitTextIntoSegments(row.text, MAX_EVENT_CHARS);
      if (segments.length === 0) {
        excludedEvents += 1;
        continue;
      }

      totalEligibleEvents += 1;
      totalSegments += segments.length;

      for (const seg of segments) {
        const isNewEventInChunk = !currentEventIds.has(row.eventId);
        const wouldExceedEvents = isNewEventInChunk && currentEventIds.size >= MAX_CHUNK_EVENTS;
        const wouldExceedChars = currentSegmentCount > 0 && currentChars + seg.text.length > MAX_CHUNK_CHARS;

        if (wouldExceedEvents || wouldExceedChars) {
          flushChunk();
        }

        if (currentStartAt === null) {
          currentStartAt = row.atMicros;
          currentStartEventId = row.eventId;
          currentStartSegmentOffset = seg.segmentOffset;
        }
        currentEndAt = row.atMicros;
        currentEndEventId = row.eventId;
        currentEndSegmentOffset = seg.segmentOffset;
        currentEventIds.add(row.eventId);
        currentSegmentCount += 1;
        currentChars += seg.text.length;
      }
    }

    if (rows.length < PLAN_PAGE_SIZE) break;
  }

  flushChunk();

  return { totalEligibleEvents, excludedEvents, totalSegments, chunks };
}

/** Reconstruct exact chronological segments for a chunk from meeting_events under the active revision fence. */
async function reconstructChunkSegments(
  db: QueryDb,
  meetingId: string,
  boundary: Pick<
    ChunkBoundaryRow,
    'start_at' | 'start_event_id' | 'start_segment_offset' | 'end_at' | 'end_event_id' | 'end_segment_offset'
  >,
): Promise<ReviewEvidenceSegment[]> {
  const { rows } = await db.query<{
    eventId: string;
    type: 'utterance' | 'request' | 'answer';
    text: string | null;
    turnId: string | null;
    lane: string | null;
    outcome: string | null;
    offsetMs: number | null;
  }>(
    `select e.id as "eventId",
            e.type,
            e.payload->>'text' as text,
            e.payload->>'turnId' as "turnId",
            e.payload->>'lane' as lane,
            e.payload->>'outcome' as outcome,
            round(extract(epoch from e.at - m.started_at) * 1000)::float8 as "offsetMs"
     from meeting_events e
     join meetings m on m.id = e.meeting_id
     where e.meeting_id = $1
       and e.type in ('utterance', 'request', 'answer')
       and (e.at, e.id) >= (timestamptz 'epoch' + ($2::bigint * interval '1 microsecond'), $3::uuid)
       and (e.at, e.id) <= (timestamptz 'epoch' + ($4::bigint * interval '1 microsecond'), $5::uuid)
     order by e.at asc, e.id asc`,
    [meetingId, boundary.start_at, boundary.start_event_id, boundary.end_at, boundary.end_event_id],
  );

  const segments: ReviewEvidenceSegment[] = [];
  for (const row of rows) {
    if (!row.text || row.text.trim().length === 0) continue;
    const parts = splitTextIntoSegments(row.text, MAX_EVENT_CHARS);
    const lane = row.lane === 'me' || row.lane === 'them' ? row.lane : null;
    const outcome = row.outcome && VALID_OUTCOMES.has(row.outcome)
      ? (row.outcome as ReviewEvidenceSegment['outcome'])
      : null;
    const turnId = row.turnId && isUuid(row.turnId) ? row.turnId : null;
    const offsetMs = Number.isSafeInteger(row.offsetMs) && row.offsetMs !== null && row.offsetMs >= 0
      ? row.offsetMs
      : null;

    for (const part of parts) {
      if (row.eventId === boundary.start_event_id && part.segmentOffset < boundary.start_segment_offset) continue;
      if (row.eventId === boundary.end_event_id && part.segmentOffset > boundary.end_segment_offset) continue;
      segments.push({
        eventId: row.eventId,
        type: row.type,
        text: part.text,
        lane,
        outcome,
        turnId,
        offsetMs,
        segmentOffset: part.segmentOffset,
        segmentEndOffset: part.segmentEndOffset,
        totalCodePoints: part.totalCodePoints,
        segmentIndex: part.segmentIndex,
        segmentCount: part.segmentCount,
      });
    }
  }

  return segments;
}

type SegmentCursor = { atMicros: bigint; eventId: string; segmentOffset: number };

function compareSegmentCursor(a: SegmentCursor, b: SegmentCursor): number {
  if (a.atMicros !== b.atMicros) return a.atMicros < b.atMicros ? -1 : 1;
  if (a.eventId !== b.eventId) return a.eventId < b.eventId ? -1 : 1;
  return a.segmentOffset - b.segmentOffset;
}

/** Reconstruct only the covered segments for the specific eventIds cited by synthesis. */
async function reconstructReferencedCoveredSegments(
  db: QueryDb,
  meetingId: string,
  eventIds: readonly string[],
  readyChunks: readonly ChunkBoundaryRow[],
): Promise<ReviewEvidenceSegment[]> {
  if (eventIds.length === 0 || readyChunks.length === 0) return [];
  const { rows } = await db.query<{
    eventId: string;
    atMicros: string;
    type: 'utterance' | 'request' | 'answer';
    text: string | null;
    turnId: string | null;
    lane: string | null;
    outcome: string | null;
    offsetMs: number | null;
  }>(
    `select e.id as "eventId",
            (extract(epoch from (e.at - timestamptz 'epoch')) * 1000000)::bigint::text as "atMicros",
            e.type,
            e.payload->>'text' as text,
            e.payload->>'turnId' as "turnId",
            e.payload->>'lane' as lane,
            e.payload->>'outcome' as outcome,
            round(extract(epoch from e.at - m.started_at) * 1000)::float8 as "offsetMs"
     from meeting_events e
     join meetings m on m.id = e.meeting_id
     where e.meeting_id = $1
       and e.id = any($2::uuid[])
       and e.type in ('utterance', 'request', 'answer')`,
    [meetingId, eventIds],
  );

  const bounds = readyChunks.map((chunk) => ({
    start: { atMicros: BigInt(chunk.start_at), eventId: chunk.start_event_id, segmentOffset: chunk.start_segment_offset },
    end: { atMicros: BigInt(chunk.end_at), eventId: chunk.end_event_id, segmentOffset: chunk.end_segment_offset },
  }));

  const covered: ReviewEvidenceSegment[] = [];
  for (const row of rows) {
    if (!row.text || row.text.trim().length === 0) continue;
    const atMicros = BigInt(row.atMicros);
    const parts = splitTextIntoSegments(row.text, MAX_EVENT_CHARS);
    const lane = row.lane === 'me' || row.lane === 'them' ? row.lane : null;
    const outcome = row.outcome && VALID_OUTCOMES.has(row.outcome)
      ? (row.outcome as ReviewEvidenceSegment['outcome'])
      : null;
    const turnId = row.turnId && isUuid(row.turnId) ? row.turnId : null;
    const offsetMs = Number.isSafeInteger(row.offsetMs) && row.offsetMs !== null && row.offsetMs >= 0
      ? row.offsetMs
      : null;

    for (const part of parts) {
      const cursor: SegmentCursor = { atMicros, eventId: row.eventId, segmentOffset: part.segmentOffset };
      const inReadyChunk = bounds.some(
        (b) => compareSegmentCursor(cursor, b.start) >= 0 && compareSegmentCursor(cursor, b.end) <= 0,
      );
      if (!inReadyChunk) continue;
      covered.push({
        eventId: row.eventId,
        type: row.type,
        text: part.text,
        lane,
        outcome,
        turnId,
        offsetMs,
        segmentOffset: part.segmentOffset,
        segmentEndOffset: part.segmentEndOffset,
        totalCodePoints: part.totalCodePoints,
        segmentIndex: part.segmentIndex,
        segmentCount: part.segmentCount,
      });
    }
  }

  return covered;
}

/** Exact coverage counts across all planned chunks of a v2 job, handling events spanning chunk boundaries. */
function computeExactCoverage(allChunks: readonly ChunkBoundaryRow[]): {
  completedChunks: number;
  coveredEvents: number;
  coveredSegments: number;
} {
  let completedChunks = 0;
  let coveredSegments = 0;
  let rawCoveredEvents = 0;

  for (const chunk of allChunks) {
    if (chunk.state === 'ready') {
      completedChunks += 1;
      coveredSegments += chunk.segment_count;
      rawCoveredEvents += chunk.event_count;
    }
  }

  // Group any contiguous sequence of chunks sharing a boundary-spanning eventId.
  let i = 0;
  while (i < allChunks.length) {
    const curr = allChunks[i]!;
    const next = allChunks[i + 1];
    if (next && curr.end_event_id === next.start_event_id) {
      const spanningId = curr.end_event_id;
      let j = i + 1;
      while (j + 1 < allChunks.length && allChunks[j]!.end_event_id === spanningId && allChunks[j + 1]!.start_event_id === spanningId) {
        j += 1;
      }
      const group = allChunks.slice(i, j + 1);
      const readyInGroup = group.filter((c) => c.state === 'ready').length;
      if (readyInGroup > 0) {
        if (readyInGroup === group.length) {
          // Fully covered across all chunks in group: count event once instead of readyInGroup times.
          rawCoveredEvents -= (readyInGroup - 1);
        } else {
          // Only partially covered so far: do not count event as fully covered yet.
          rawCoveredEvents -= readyInGroup;
        }
      }
      i = j;
    } else {
      i += 1;
    }
  }

  return {
    completedChunks,
    coveredEvents: Math.max(0, rawCoveredEvents),
    coveredSegments,
  };
}

export async function readEvidenceReview(
  db: Db,
  a: Scope,
  enabled: boolean,
  options?: ReadEvidenceReviewOptions,
): Promise<ReviewStatus> {
  return publicState(db, await ownerState(db, a), enabled, options);
}

/** Read paginated validated per-chunk details for a v2 review (so early sections are never lost to global caps). */
export async function readEvidenceReviewChunks(
  db: Db,
  a: Scope,
  options?: { offset?: number; limit?: number },
): Promise<{
  meetingId: string;
  reviewVersion: 2;
  totalChunks: number;
  offset: number;
  limit: number;
  chunks: Array<{
    ordinal: number;
    state: 'pending' | 'processing' | 'ready' | 'failed';
    eventCount: number;
    segmentCount: number;
    result: ValidatedReviewV2Output | null;
  }>;
}> {
  const offset = Math.max(0, Math.floor(options?.offset ?? 0));
  const limit = Math.max(1, Math.min(50, Math.floor(options?.limit ?? 10)));
  const row = await ownerState(db, a);
  if (row.state !== 'closed' || !row.current || row.review_version !== REVIEW_VERSION_V2) {
    throw new CoreError('not_found');
  }
  const { rows } = await db.query<{
    ordinal: number;
    state: 'pending' | 'processing' | 'ready' | 'failed';
    event_count: number;
    segment_count: number;
    result: ValidatedReviewV2Output | null;
  }>(
    `select c.ordinal, c.state, c.event_count, c.segment_count, c.result
     from evidence_review_chunks c
     join evidence_review_jobs j on j.meeting_id = c.meeting_id
     where c.meeting_id = $1
       and c.closed_at = j.closed_at
       and c.input_revision = j.input_revision
       and c.review_version = 2
     order by c.ordinal asc
     offset $2 limit $3`,
    [a.meetingId, offset, limit],
  );
  return {
    meetingId: a.meetingId,
    reviewVersion: 2,
    totalChunks: row.planned_chunks ?? 0,
    offset,
    limit,
    chunks: rows.map((r) => ({
      ordinal: r.ordinal,
      state: r.state,
      eventCount: r.event_count,
      segmentCount: r.segment_count,
      result: r.result ?? null,
    })),
  };
}

export async function requestEvidenceReview(
  db: Db,
  a: Scope,
  enabled: boolean,
  options?: RequestEvidenceReviewOptions,
): Promise<ReviewStatus> {
  // Preserve exact legacy v1 behavior when called with the 3-argument signature.
  if (!options || options.version === REVIEW_VERSION_V1) {
    return transaction(db, async (client) => {
      await client.query('select id from meetings where id = $1 and user_id = $2 for update', [a.meetingId, a.userId]);
      const row = await ownerState(client, a);
      const status = await publicState(client, row, enabled);
      if (!enabled || status.state === 'ready' || status.state === 'pending' || status.state === 'not_applicable') return status;
      if (!(await sourceV1(client, a.meetingId)).events.length) return { state: 'empty' };
      await client.query('delete from evidence_review_chunks where meeting_id = $1', [a.meetingId]);
      await client.query(
        `insert into evidence_review_jobs (meeting_id, closed_at, input_revision, state, review_version, processing_stage)
         values ($1, $2, $3, 'pending', 1, 'legacy') on conflict (meeting_id) do update
         set closed_at = excluded.closed_at, input_revision = excluded.input_revision, state = 'pending',
             review_version = 1, processing_stage = 'legacy',
             attempts = 0, available_at = clock_timestamp(), lease_token = null, lease_until = null,
             result = null, failure_code = null, total_eligible_events = 0, excluded_events = 0,
             planned_chunks = 0, completed_chunks = 0, covered_events = 0, covered_segments = 0, total_segments = 0`,
        [a.meetingId, row.closed_at, row.revision],
      );
      return { state: 'pending' };
    });
  }

  // Review v2 flow.
  return transaction(db, async (client) => {
    await client.query('select id from meetings where id = $1 and user_id = $2 for update', [a.meetingId, a.userId]);
    const row = await ownerState(client, a);
    if (row.state !== 'closed') return { state: 'not_applicable' };
    if (!enabled) return { state: 'unavailable' };

    const isCurrentV2 = row.current && row.review_version === REVIEW_VERSION_V2;
    const isActivePendingV2 = isCurrentV2 && row.job_state === 'pending' && !row.expired && !row.has_failed_chunk;
    if (isActivePendingV2) {
      return publicState(client, row, enabled, { heartbeatTtlSeconds: options.heartbeatTtlSeconds });
    }
    if (isCurrentV2 && row.job_state === 'ready' && row.result) {
      return row.result;
    }
    if (isCurrentV2 && row.job_state === 'partial' && !options.continuePartial && row.result) {
      return row.result;
    }

    // Worker availability check (required by default for v2 new/continued requests).
    const requireWorkerOnline = options.requireWorkerOnline !== false;
    const health = await getReviewWorkerHealth(client, {
      minProtocolVersion: 2,
      ttlSeconds: options.heartbeatTtlSeconds,
    });
    if (requireWorkerOnline && !health.compatibleWorkerOnline) {
      return { state: 'worker_unavailable', workerHealth: health };
    }

    // Per-owner rate limit (does not affect idempotent pending/ready reads above).
    if (!options.bypassRateLimit) {
      const rate = checkAndConsumeRateLimit(
        a.userId,
        options.nowMs ?? Date.now(),
        options.rateLimitMaxRequests ?? DEFAULT_RATE_LIMIT_MAX_REQUESTS,
        options.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS,
      );
      if (!rate.allowed) {
        return { state: 'rate_limited', retryAfterSeconds: rate.retryAfterSeconds };
      }
    }

    const requestedBudget = Math.max(
      1,
      Math.min(MAX_CHUNKS_BUDGET_LIMIT, Math.floor(options.maxChunksBudget ?? DEFAULT_MAX_CHUNKS_BUDGET)),
    );

    // Case A: User-controlled continuation of a partial v2 review without losing completed chunks.
    if (isCurrentV2 && row.job_state === 'partial' && options.continuePartial) {
      const addChunks = Math.max(
        1,
        Math.min(MAX_CHUNKS_BUDGET_LIMIT, Math.floor(options.additionalChunks ?? requestedBudget)),
      );
      const currentBudget = row.max_chunks_budget ?? DEFAULT_MAX_CHUNKS_BUDGET;
      const plannedChunks = row.planned_chunks ?? 0;
      const nextBudget = Math.min(plannedChunks, Math.min(MAX_CHUNKS_BUDGET_LIMIT, currentBudget + addChunks));
      if (nextBudget <= currentBudget && row.result) {
        return row.result;
      }

      await client.query(
        `update evidence_review_jobs
         set state = 'pending',
             processing_stage = 'chunking',
             max_chunks_budget = $2,
             attempts = 0,
             available_at = clock_timestamp(),
             lease_token = null,
             lease_until = null,
             failure_code = null
         where meeting_id = $1`,
        [a.meetingId, nextBudget],
      );
      return publicState(client, await ownerState(client, a), enabled, {
        heartbeatTtlSeconds: options.heartbeatTtlSeconds,
      });
    }

    // Case B: Resume failed v2 job on the exact same revision, preserving already-ready chunks.
    if (isCurrentV2 && (row.job_state === 'failed' || row.expired || row.has_failed_chunk)) {
      const { rows: [chunkMeta] } = await client.query<{ cnt: number }>(
        `select count(*)::int as cnt
         from evidence_review_chunks
         where meeting_id = $1 and closed_at = $2 and input_revision = $3 and review_version = 2`,
        [a.meetingId, row.closed_at, row.revision],
      );
      if ((chunkMeta?.cnt ?? 0) > 0) {
        const effectiveBudget = Math.max(row.max_chunks_budget ?? DEFAULT_MAX_CHUNKS_BUDGET, requestedBudget);
        await client.query(
          `update evidence_review_chunks
           set state = 'pending',
               attempts = 0,
               available_at = clock_timestamp(),
               lease_token = null,
               lease_until = null,
               failure_code = null
           where meeting_id = $1 and closed_at = $2 and input_revision = $3 and review_version = 2
             and ordinal < $4 and state <> 'ready'`,
          [a.meetingId, row.closed_at, row.revision, effectiveBudget],
        );
        await client.query(
          `update evidence_review_jobs
           set state = 'pending',
               processing_stage = case when completed_chunks > 0 then 'chunking' else 'queued' end,
               max_chunks_budget = $2,
               attempts = 0,
               available_at = clock_timestamp(),
               lease_token = null,
               lease_until = null,
               failure_code = null
           where meeting_id = $1`,
          [a.meetingId, effectiveBudget],
        );
        return publicState(client, await ownerState(client, a), enabled, {
          heartbeatTtlSeconds: options.heartbeatTtlSeconds,
        });
      }
    }

    // Case C: Plan chronological v2 chunks from scratch for current closed revision.
    const plan = await planEvidenceReviewChunks(client, a.meetingId);
    if (plan.totalEligibleEvents === 0 || plan.chunks.length === 0) {
      return { state: 'empty', excludedEvents: plan.excludedEvents };
    }

    await client.query('delete from evidence_review_chunks where meeting_id = $1', [a.meetingId]);
    await client.query(
      `insert into evidence_review_jobs (
         meeting_id, closed_at, input_revision, state, review_version, processing_stage,
         total_eligible_events, excluded_events, planned_chunks, completed_chunks,
         covered_events, covered_segments, total_segments, max_chunks_budget,
         attempts, available_at, lease_token, lease_until, result, failure_code
       )
       values ($1, $2, $3, 'pending', 2, 'queued', $4, $5, $6, 0, 0, 0, $7, $8, 0, clock_timestamp(), null, null, null, null)
       on conflict (meeting_id) do update
         set closed_at = excluded.closed_at,
             input_revision = excluded.input_revision,
             state = 'pending',
             review_version = 2,
             processing_stage = 'queued',
             total_eligible_events = excluded.total_eligible_events,
             excluded_events = excluded.excluded_events,
             planned_chunks = excluded.planned_chunks,
             completed_chunks = 0,
             covered_events = 0,
             covered_segments = 0,
             total_segments = excluded.total_segments,
             max_chunks_budget = excluded.max_chunks_budget,
             attempts = 0,
             available_at = clock_timestamp(),
             lease_token = null,
             lease_until = null,
             result = null,
             failure_code = null`,
      [
        a.meetingId,
        row.closed_at,
        row.revision,
        plan.totalEligibleEvents,
        plan.excludedEvents,
        plan.chunks.length,
        plan.totalSegments,
        requestedBudget,
      ],
    );

    // Insert chunk boundary metadata in bounded batches.
    const ordinals = plan.chunks.map((c) => c.ordinal);
    const startAts = plan.chunks.map((c) => c.startAt);
    const startEventIds = plan.chunks.map((c) => c.startEventId);
    const startSegmentOffsets = plan.chunks.map((c) => c.startSegmentOffset);
    const endAts = plan.chunks.map((c) => c.endAt);
    const endEventIds = plan.chunks.map((c) => c.endEventId);
    const endSegmentOffsets = plan.chunks.map((c) => c.endSegmentOffset);
    const eventCounts = plan.chunks.map((c) => c.eventCount);
    const segmentCounts = plan.chunks.map((c) => c.segmentCount);

    await client.query(
      `insert into evidence_review_chunks (
         meeting_id, closed_at, input_revision, review_version, ordinal,
         start_at, start_event_id, start_segment_offset,
         end_at, end_event_id, end_segment_offset,
         event_count, segment_count, state
       )
       select $1::uuid, $2::timestamptz, $3::bigint, 2,
              t.ordinal, t.start_at, t.start_event_id, t.start_segment_offset,
              t.end_at, t.end_event_id, t.end_segment_offset,
              t.event_count, t.segment_count, 'pending'
       from unnest(
         $4::int[], $5::bigint[], $6::text[], $7::int[],
         $8::bigint[], $9::text[], $10::int[],
         $11::int[], $12::int[]
       ) as t(
         ordinal, start_at, start_event_id, start_segment_offset,
         end_at, end_event_id, end_segment_offset,
         event_count, segment_count
       )`,
      [
        a.meetingId,
        row.closed_at,
        row.revision,
        ordinals,
        startAts,
        startEventIds,
        startSegmentOffsets,
        endAts,
        endEventIds,
        endSegmentOffsets,
        eventCounts,
        segmentCounts,
      ],
    );

    return publicState(client, await ownerState(client, a), enabled, {
      heartbeatTtlSeconds: options.heartbeatTtlSeconds,
    });
  });
}

export function requestEvidenceReviewV2(
  db: Db,
  a: Scope,
  enabled: boolean,
  options?: Omit<RequestEvidenceReviewOptions, 'version'>,
): Promise<ReviewStatus> {
  return requestEvidenceReview(db, a, enabled, { ...options, version: REVIEW_VERSION_V2 });
}

export function continueEvidenceReview(
  db: Db,
  a: Scope,
  enabled: boolean,
  options?: Omit<RequestEvidenceReviewOptions, 'version' | 'continuePartial'>,
): Promise<ReviewStatus> {
  return requestEvidenceReview(db, a, enabled, { ...options, version: REVIEW_VERSION_V2, continuePartial: true });
}

/** Legacy v1 worker claim: MUST NOT claim v2 jobs or chunks. */
export async function claimEvidenceReview(db: Db) {
  return transaction(db, async (client) => {
    const { rows: [job] } = await client.query<{ meetingId: string; closureId: string; inputRevision: string }>(
      `select m.id as "meetingId", j.closed_at::text as "closureId", j.input_revision::text as "inputRevision"
       from evidence_review_jobs j join meetings m on m.id = j.meeting_id
       join users u on u.id = m.user_id join allowed_emails ae on ae.email = u.email
       where m.state = 'closed' and m.ended_at = j.closed_at and m.evidence_revision = j.input_revision
         and j.review_version = 1
         and j.state = 'pending' and j.available_at <= clock_timestamp() and j.attempts < $1
         and (j.lease_until is null or j.lease_until <= clock_timestamp())
         and greatest(m.ended_at, m.last_event_at) <= clock_timestamp() - $2::int * interval '1 second'
       order by j.available_at, m.id limit 1 for update of m skip locked`,
      [MAX_ATTEMPTS, QUIET_SECONDS],
    );
    if (!job) return { job: null };
    const token = randomUUID();
    const lease = await client.query(
      `update evidence_review_jobs j set attempts = attempts + 1, lease_token = $2,
         lease_until = clock_timestamp() + $3::int * interval '1 second'
       from meetings m where j.meeting_id = $1 and m.id = j.meeting_id and m.state = 'closed'
         and m.ended_at = j.closed_at and m.evidence_revision = j.input_revision and j.input_revision = $5
         and j.review_version = 1
         and j.state = 'pending' and j.available_at <= clock_timestamp() and j.attempts < $4
         and (j.lease_until is null or j.lease_until <= clock_timestamp())`,
      [job.meetingId, token, LEASE_SECONDS, MAX_ATTEMPTS, job.inputRevision],
    );
    if (!lease.rowCount) return { job: null };
    return { job: { ...job, token, reviewVersion: REVIEW_VERSION_V1, ...await sourceV1(client, job.meetingId) } };
  });
}

type FinishV1 = { meetingId: string; token: string } & (
  { outcome: 'completed'; items: unknown } | { outcome: 'retryable' | 'failed' }
);

/** Legacy v1 worker finish: scoped strictly to review_version = 1. */
export async function finishEvidenceReview(db: Db, a: FinishV1): Promise<{ accepted: boolean }> {
  return transaction(db, async (client) => {
    await client.query('select id from meetings where id = $1 for update', [a.meetingId]);
    const { rows: [job] } = await client.query<{ closureId: string; inputRevision: string; attempts: number }>(
      `select j.closed_at::text as "closureId", j.input_revision::text as "inputRevision", j.attempts
       from evidence_review_jobs j join meetings m on m.id = j.meeting_id
       join users u on u.id = m.user_id join allowed_emails ae on ae.email = u.email
       where m.id = $1 and m.state = 'closed' and m.ended_at = j.closed_at and m.evidence_revision = j.input_revision
         and j.review_version = 1
         and j.state = 'pending' and j.lease_token = $2 and j.lease_until > clock_timestamp()`,
      [a.meetingId, a.token],
    );
    if (!job) return { accepted: false };
    let result: ReadyV1 | null = null;
    if (a.outcome === 'completed') {
      const { events, coverage } = await sourceV1(client, a.meetingId);
      const items = validateReviewItems(a.items, events);
      if (items) {
        result = {
          state: 'ready',
          meetingId: a.meetingId,
          closureId: job.closureId,
          inputRevision: job.inputRevision,
          reviewVersion: REVIEW_VERSION_V1,
          coverage,
          items,
        };
      }
    }
    const retry = a.outcome === 'retryable' && job.attempts < MAX_ATTEMPTS;
    const update = await client.query(
      `update evidence_review_jobs set state = $3, result = $4, lease_token = null, lease_until = null,
         available_at = clock_timestamp() + $5::int * interval '1 second'
       where meeting_id = $1 and review_version = 1 and lease_token = $2 and lease_until > clock_timestamp()`,
      [a.meetingId, a.token, result ? 'ready' : retry ? 'pending' : 'failed', result, RETRY_SECONDS],
    );
    return { accepted: update.rowCount === 1 };
  });
}

/** Review v2 worker claim: claims either next pending/expired chunk within budget, or final synthesis. */
export async function claimEvidenceReviewV2(
  db: Db,
  options?: ClaimEvidenceReviewV2Options,
): Promise<{ job: ClaimedJobV2 | null }> {
  const quietSeconds = Math.max(0, Math.floor(options?.quietSeconds ?? QUIET_SECONDS));
  return transaction(db, async (client) => {
    // 1. Try claiming next eligible chunk within budget (including expired processing leases).
    const { rows: [chunkCandidate] } = await client.query<{
      chunkId: string;
      meetingId: string;
      closureId: string;
      inputRevision: string;
      ordinal: number;
      start_at: string;
      start_event_id: string;
      start_segment_offset: number;
      end_at: string;
      end_event_id: string;
      end_segment_offset: number;
      event_count: number;
      segment_count: number;
      total_eligible_events: number;
      excluded_events: number;
      total_segments: number;
      planned_chunks: number;
      completed_chunks: number;
      max_chunks_budget: number;
    }>(
      `select c.id as "chunkId", m.id as "meetingId", j.closed_at::text as "closureId",
              j.input_revision::text as "inputRevision", c.ordinal,
              c.start_at::text, c.start_event_id, c.start_segment_offset,
              c.end_at::text, c.end_event_id, c.end_segment_offset,
              c.event_count, c.segment_count,
              j.total_eligible_events, j.excluded_events, j.total_segments,
              j.planned_chunks, j.completed_chunks, j.max_chunks_budget
       from evidence_review_chunks c
       join evidence_review_jobs j on j.meeting_id = c.meeting_id
       join meetings m on m.id = j.meeting_id
       join users u on u.id = m.user_id
       join allowed_emails ae on ae.email = u.email
       where m.state = 'closed'
         and m.ended_at = j.closed_at
         and m.evidence_revision = j.input_revision
         and j.review_version = 2
         and j.state = 'pending'
         and c.closed_at = j.closed_at
         and c.input_revision = j.input_revision
         and c.review_version = 2
         and c.ordinal < j.max_chunks_budget
         and c.attempts < $1
         and (
           (c.state = 'pending' and c.available_at <= clock_timestamp())
           or (c.state = 'processing' and c.lease_until <= clock_timestamp())
         )
         and not exists (
           select 1 from evidence_review_chunks f
           where f.meeting_id = j.meeting_id
             and f.closed_at = j.closed_at
             and f.input_revision = j.input_revision
             and f.review_version = 2
             and f.ordinal < j.max_chunks_budget
             and (f.state = 'failed' or (f.state = 'processing' and f.attempts >= $1 and f.lease_until <= clock_timestamp()))
         )
         and greatest(m.ended_at, m.last_event_at) <= clock_timestamp() - $2::int * interval '1 second'
       order by c.available_at asc, c.meeting_id asc, c.ordinal asc
       limit 1
       for update of c skip locked`,
      [MAX_ATTEMPTS, quietSeconds],
    );

    if (chunkCandidate) {
      const token = randomUUID();
      const lease = await client.query(
        `update evidence_review_chunks c
         set state = 'processing',
             attempts = c.attempts + 1,
             lease_token = $2,
             lease_until = clock_timestamp() + $3::int * interval '1 second',
             failure_code = null
         from evidence_review_jobs j
         join meetings m on m.id = j.meeting_id
         where c.id = $1
           and j.meeting_id = c.meeting_id
           and m.state = 'closed'
           and m.ended_at = j.closed_at
           and m.evidence_revision = j.input_revision
           and j.input_revision = $5
           and j.review_version = 2
           and j.state = 'pending'
           and c.closed_at = j.closed_at
           and c.input_revision = j.input_revision
           and c.ordinal < j.max_chunks_budget
           and c.attempts < $4
           and (
             (c.state = 'pending' and c.available_at <= clock_timestamp())
             or (c.state = 'processing' and c.lease_until <= clock_timestamp())
           )
           and not exists (
             select 1 from evidence_review_chunks f
             where f.meeting_id = j.meeting_id
               and f.closed_at = j.closed_at
               and f.input_revision = j.input_revision
               and f.review_version = 2
               and f.ordinal < j.max_chunks_budget
               and (f.state = 'failed' or (f.state = 'processing' and f.attempts >= $4 and f.lease_until <= clock_timestamp()))
           )`,
        [chunkCandidate.chunkId, token, LEASE_SECONDS, MAX_ATTEMPTS, chunkCandidate.inputRevision],
      );
      if (lease.rowCount === 1) {
        await client.query(
          `update evidence_review_jobs
           set processing_stage = 'chunking'
           where meeting_id = $1 and processing_stage = 'queued'`,
          [chunkCandidate.meetingId],
        );
        const segments = await reconstructChunkSegments(client, chunkCandidate.meetingId, chunkCandidate);
        return {
          job: {
            reviewVersion: 2,
            stage: 'chunk',
            meetingId: chunkCandidate.meetingId,
            closureId: chunkCandidate.closureId,
            inputRevision: chunkCandidate.inputRevision,
            token,
            ordinal: chunkCandidate.ordinal,
            plannedChunks: chunkCandidate.planned_chunks,
            budgetChunks: Math.min(chunkCandidate.planned_chunks, chunkCandidate.max_chunks_budget),
            chunk: {
              ordinal: chunkCandidate.ordinal,
              eventCount: chunkCandidate.event_count,
              segmentCount: chunkCandidate.segment_count,
              startSegmentOffset: chunkCandidate.start_segment_offset,
              endSegmentOffset: chunkCandidate.end_segment_offset,
            },
            coverage: {
              totalEligibleEvents: chunkCandidate.total_eligible_events,
              excludedEvents: chunkCandidate.excluded_events,
              totalSegments: chunkCandidate.total_segments,
              plannedChunks: chunkCandidate.planned_chunks,
              completedChunks: chunkCandidate.completed_chunks,
              deliveryConfirmed: false,
            },
            segments,
          },
        };
      }
    }

    // 2. Otherwise try claiming final synthesis when all budgeted chunks are ready.
    const { rows: [synthCandidate] } = await client.query<{
      meetingId: string;
      closureId: string;
      inputRevision: string;
      total_eligible_events: number;
      excluded_events: number;
      total_segments: number;
      planned_chunks: number;
      max_chunks_budget: number;
    }>(
      `select m.id as "meetingId", j.closed_at::text as "closureId", j.input_revision::text as "inputRevision",
              j.total_eligible_events, j.excluded_events, j.total_segments,
              j.planned_chunks, j.max_chunks_budget
       from evidence_review_jobs j
       join meetings m on m.id = j.meeting_id
       join users u on u.id = m.user_id
       join allowed_emails ae on ae.email = u.email
       where m.state = 'closed'
         and m.ended_at = j.closed_at
         and m.evidence_revision = j.input_revision
         and j.review_version = 2
         and j.state = 'pending'
         and j.planned_chunks > 0
         and j.available_at <= clock_timestamp()
         and j.attempts < $1
         and (j.lease_until is null or j.lease_until <= clock_timestamp())
         and greatest(m.ended_at, m.last_event_at) <= clock_timestamp() - $2::int * interval '1 second'
         and not exists (
           select 1 from evidence_review_chunks c
           where c.meeting_id = j.meeting_id
             and c.closed_at = j.closed_at
             and c.input_revision = j.input_revision
             and c.review_version = 2
             and c.ordinal < j.max_chunks_budget
             and c.state <> 'ready'
         )
         and exists (
           select 1 from evidence_review_chunks c
           where c.meeting_id = j.meeting_id
             and c.closed_at = j.closed_at
             and c.input_revision = j.input_revision
             and c.review_version = 2
             and c.ordinal < j.max_chunks_budget
             and c.state = 'ready'
         )
       order by j.available_at asc, m.id asc
       limit 1
       for update of j skip locked`,
      [MAX_ATTEMPTS, quietSeconds],
    );

    if (!synthCandidate) return { job: null };

    const token = randomUUID();
    const lease = await client.query(
      `update evidence_review_jobs j
       set processing_stage = 'synthesizing',
           attempts = j.attempts + 1,
           lease_token = $2,
           lease_until = clock_timestamp() + $3::int * interval '1 second',
           failure_code = null
       from meetings m
       where j.meeting_id = $1
         and m.id = j.meeting_id
         and m.state = 'closed'
         and m.ended_at = j.closed_at
         and m.evidence_revision = j.input_revision
         and j.input_revision = $5
         and j.review_version = 2
         and j.state = 'pending'
         and j.available_at <= clock_timestamp()
         and j.attempts < $4
         and (j.lease_until is null or j.lease_until <= clock_timestamp())`,
      [synthCandidate.meetingId, token, LEASE_SECONDS, MAX_ATTEMPTS, synthCandidate.inputRevision],
    );
    if (lease.rowCount !== 1) return { job: null };

    const { rows: allChunks } = await client.query<ChunkBoundaryRow>(
      `select ordinal, start_at::text, start_event_id, start_segment_offset,
              end_at::text, end_event_id, end_segment_offset,
              event_count, segment_count, state, result
       from evidence_review_chunks
       where meeting_id = $1 and closed_at = $2 and input_revision = $3 and review_version = 2
       order by ordinal asc`,
      [synthCandidate.meetingId, synthCandidate.closureId, synthCandidate.inputRevision],
    );

    const readyChunks = allChunks.filter((c) => c.state === 'ready' && c.ordinal < synthCandidate.max_chunks_budget);
    const exact = computeExactCoverage(allChunks);
    const complete = exact.completedChunks === synthCandidate.planned_chunks;

    return {
      job: {
        reviewVersion: 2,
        stage: 'synthesis',
        meetingId: synthCandidate.meetingId,
        closureId: synthCandidate.closureId,
        inputRevision: synthCandidate.inputRevision,
        token,
        coverage: {
          totalEligibleEvents: synthCandidate.total_eligible_events,
          excludedEvents: synthCandidate.excluded_events,
          coveredEvents: exact.coveredEvents,
          coveredSegments: exact.coveredSegments,
          totalSegments: synthCandidate.total_segments,
          plannedChunks: synthCandidate.planned_chunks,
          completedChunks: exact.completedChunks,
          budgetChunks: Math.min(synthCandidate.planned_chunks, synthCandidate.max_chunks_budget),
          partial: !complete,
          complete,
          deliveryConfirmed: false,
        },
        chunks: readyChunks.map((c) => ({
          ordinal: c.ordinal,
          eventCount: c.event_count,
          segmentCount: c.segment_count,
          result: c.result ?? { items: [], questionCoverage: [], observedGaps: [], practiceTopics: [] },
        })),
      },
    };
  });
}

/** Finish a v2 chunk stage under strict revision, allowlist, ordinal, and lease fencing. */
export async function finishEvidenceReviewChunk(
  db: Db,
  rawInput: FinishEvidenceReviewChunkInput,
): Promise<{ accepted: boolean }> {
  const input = finishEvidenceReviewChunkSchema.parse(rawInput);
  return transaction(db, async (client) => {
    await client.query('select id from meetings where id = $1 for update', [input.meetingId]);
    const { rows: [chunk] } = await client.query<
      ChunkBoundaryRow & { chunkId: string; attempts: number; closureId: string; inputRevision: string }
    >(
      `select c.id as "chunkId", c.ordinal, c.attempts,
              j.closed_at::text as "closureId", j.input_revision::text as "inputRevision",
              c.start_at::text, c.start_event_id, c.start_segment_offset,
              c.end_at::text, c.end_event_id, c.end_segment_offset,
              c.event_count, c.segment_count, c.state
       from evidence_review_chunks c
       join evidence_review_jobs j on j.meeting_id = c.meeting_id
       join meetings m on m.id = j.meeting_id
       join users u on u.id = m.user_id
       join allowed_emails ae on ae.email = u.email
       where m.id = $1
         and m.state = 'closed'
         and m.ended_at = j.closed_at
         and m.evidence_revision = j.input_revision
         and j.review_version = 2
         and j.state = 'pending'
         and j.closed_at::text = $2
         and j.input_revision::text = $3
         and c.closed_at = j.closed_at
         and c.input_revision = j.input_revision
         and c.review_version = 2
         and c.ordinal = $4
         and c.state = 'processing'
         and c.lease_token = $5
         and c.lease_until > clock_timestamp()`,
      [input.meetingId, input.closureId, input.inputRevision, input.ordinal, input.token],
    );
    if (!chunk) return { accepted: false };

    if (input.outcome === 'completed') {
      const segments = await reconstructChunkSegments(client, input.meetingId, chunk);
      const validated = validateReviewV2Output(input.output, segments);
      if (validated) {
        const update = await client.query(
          `update evidence_review_chunks
           set state = 'ready',
               result = $2,
               lease_token = null,
               lease_until = null,
               failure_code = null
           where id = $1 and lease_token = $3 and lease_until > clock_timestamp()`,
          [chunk.chunkId, validated, input.token],
        );
        if (update.rowCount !== 1) return { accepted: false };

        const { rows: allChunks } = await client.query<ChunkBoundaryRow>(
          `select ordinal, start_at::text, start_event_id, start_segment_offset,
                  end_at::text, end_event_id, end_segment_offset,
                  event_count, segment_count, state
           from evidence_review_chunks
           where meeting_id = $1 and closed_at = $2 and input_revision = $3 and review_version = 2
           order by ordinal asc`,
          [input.meetingId, chunk.closureId, chunk.inputRevision],
        );
        const exact = computeExactCoverage(allChunks);
        await client.query(
          `update evidence_review_jobs
           set completed_chunks = $2,
               covered_events = $3,
               covered_segments = $4
           where meeting_id = $1`,
          [input.meetingId, exact.completedChunks, exact.coveredEvents, exact.coveredSegments],
        );
        return { accepted: true };
      }

      // Invalid output / unverified quote -> fail chunk & parent job cleanly without hanging lease.
      const failChunk = await client.query(
        `update evidence_review_chunks
         set state = 'failed',
             result = null,
             lease_token = null,
             lease_until = null,
             failure_code = 'invalid_evidence'
         where id = $1 and lease_token = $2 and lease_until > clock_timestamp()`,
        [chunk.chunkId, input.token],
      );
      if (failChunk.rowCount !== 1) return { accepted: false };
      await client.query(
        `update evidence_review_jobs
         set state = 'failed',
             processing_stage = 'failed',
             failure_code = 'invalid_evidence',
             lease_token = null,
             lease_until = null
         where meeting_id = $1`,
        [input.meetingId],
      );
      return { accepted: true };
    }

    const code = sanitizeReviewWorkerError(input.failureCode) ?? (input.outcome === 'retryable' ? 'chunk_retryable' : 'chunk_failed');
    const retry = input.outcome === 'retryable' && chunk.attempts < MAX_ATTEMPTS;

    const update = await client.query(
      `update evidence_review_chunks
       set state = $3,
           lease_token = null,
           lease_until = null,
           available_at = clock_timestamp() + $4::int * interval '1 second',
           failure_code = $5
       where id = $1 and lease_token = $2 and lease_until > clock_timestamp()`,
      [chunk.chunkId, input.token, retry ? 'pending' : 'failed', RETRY_SECONDS, retry ? code : (input.outcome === 'retryable' ? 'attempts_exhausted' : code)],
    );
    if (update.rowCount !== 1) return { accepted: false };

    if (!retry) {
      await client.query(
        `update evidence_review_jobs
         set state = 'failed',
             processing_stage = 'failed',
             failure_code = $2,
             lease_token = null,
             lease_until = null
         where meeting_id = $1`,
        [input.meetingId, input.outcome === 'retryable' ? 'attempts_exhausted' : code],
      );
    }

    return { accepted: true };
  });
}

/** Finish final v2 synthesis, re-verifying every cited eventId & exact quote against stored meeting_events under the revision fence. */
export async function finishEvidenceReviewSynthesis(
  db: Db,
  rawInput: FinishEvidenceReviewSynthesisInput,
): Promise<{ accepted: boolean }> {
  const input = finishEvidenceReviewSynthesisSchema.parse(rawInput);
  return transaction(db, async (client) => {
    await client.query('select id from meetings where id = $1 for update', [input.meetingId]);
    const { rows: [job] } = await client.query<{
      closureId: string;
      inputRevision: string;
      attempts: number;
      total_eligible_events: number;
      excluded_events: number;
      planned_chunks: number;
      total_segments: number;
      max_chunks_budget: number;
    }>(
      `select j.closed_at::text as "closureId", j.input_revision::text as "inputRevision", j.attempts,
              j.total_eligible_events, j.excluded_events, j.planned_chunks, j.total_segments, j.max_chunks_budget
       from evidence_review_jobs j
       join meetings m on m.id = j.meeting_id
       join users u on u.id = m.user_id
       join allowed_emails ae on ae.email = u.email
       where m.id = $1
         and m.state = 'closed'
         and m.ended_at = j.closed_at
         and m.evidence_revision = j.input_revision
         and j.review_version = 2
         and j.state = 'pending'
         and j.closed_at::text = $2
         and j.input_revision::text = $3
         and j.lease_token = $4
         and j.lease_until > clock_timestamp()`,
      [input.meetingId, input.closureId, input.inputRevision, input.token],
    );
    if (!job) return { accepted: false };

    if (input.outcome === 'completed') {
      const { rows: allChunks } = await client.query<ChunkBoundaryRow>(
        `select ordinal, start_at::text, start_event_id, start_segment_offset,
                end_at::text, end_event_id, end_segment_offset,
                event_count, segment_count, state, result
         from evidence_review_chunks
         where meeting_id = $1 and closed_at = $2 and input_revision = $3 and review_version = 2
         order by ordinal asc`,
        [input.meetingId, job.closureId, job.inputRevision],
      );

      const budgetedChunks = allChunks.filter((c) => c.ordinal < job.max_chunks_budget);
      if (budgetedChunks.length === 0 || budgetedChunks.some((c) => c.state !== 'ready')) {
        return { accepted: false };
      }

      const referencedIds = collectReferencedEventIds(input.output);
      let validated: ValidatedReviewV2Output | null = null;
      if (referencedIds !== null) {
        const coveredSegments = await reconstructReferencedCoveredSegments(
          client,
          input.meetingId,
          referencedIds,
          budgetedChunks,
        );
        validated = validateReviewV2Output(input.output, coveredSegments);
      }

      if (!validated) {
        const fail = await client.query(
          `update evidence_review_jobs
           set state = 'failed',
               processing_stage = 'failed',
               result = null,
               lease_token = null,
               lease_until = null,
               failure_code = 'invalid_evidence'
           where meeting_id = $1 and review_version = 2 and lease_token = $2 and lease_until > clock_timestamp()`,
          [input.meetingId, input.token],
        );
        return { accepted: fail.rowCount === 1 };
      }

      const exact = computeExactCoverage(allChunks);
      const isComplete = exact.completedChunks === job.planned_chunks && exact.coveredSegments === job.total_segments;
      const isPartial = !isComplete;
      const finalState: 'ready' | 'partial' = isComplete ? 'ready' : 'partial';

      const finalResult: ReadyOrPartialV2 = {
        state: finalState,
        meetingId: input.meetingId,
        closureId: job.closureId,
        inputRevision: job.inputRevision,
        reviewVersion: 2,
        legacy: false,
        canContinue: isPartial && job.max_chunks_budget < MAX_CHUNKS_BUDGET_LIMIT,
        coverage: {
          totalEligibleEvents: job.total_eligible_events,
          coveredEvents: exact.coveredEvents,
          excludedEvents: job.excluded_events,
          plannedChunks: job.planned_chunks,
          completedChunks: exact.completedChunks,
          coveredSegments: exact.coveredSegments,
          totalSegments: job.total_segments,
          maxChunksBudget: job.max_chunks_budget,
          complete: isComplete,
          partial: isPartial,
          deliveryConfirmed: false,
          reviewVersion: 2,
          legacy: false,
          storedEventsAtLeast: job.total_eligible_events,
          includedEvents: exact.coveredEvents,
          truncated: isPartial,
        },
        items: validated.items,
        questionCoverage: validated.questionCoverage,
        observedGaps: validated.observedGaps,
        practiceTopics: validated.practiceTopics,
        chunkSummaries: budgetedChunks.map((c) => ({
          ordinal: c.ordinal,
          eventCount: c.event_count,
          segmentCount: c.segment_count,
          itemsCount: c.result?.items.length ?? 0,
        })),
      };

      const update = await client.query(
        `update evidence_review_jobs
         set state = $3,
             processing_stage = $3,
             result = $4,
             completed_chunks = $5,
             covered_events = $6,
             covered_segments = $7,
             lease_token = null,
             lease_until = null,
             failure_code = null
         where meeting_id = $1 and review_version = 2 and lease_token = $2 and lease_until > clock_timestamp()`,
        [
          input.meetingId,
          input.token,
          finalState,
          finalResult,
          exact.completedChunks,
          exact.coveredEvents,
          exact.coveredSegments,
        ],
      );
      return { accepted: update.rowCount === 1 };
    }

    const code = sanitizeReviewWorkerError(input.failureCode) ?? (input.outcome === 'retryable' ? 'synthesis_retryable' : 'synthesis_failed');
    const retry = input.outcome === 'retryable' && job.attempts < MAX_ATTEMPTS;
    const update = await client.query(
      `update evidence_review_jobs
       set state = $3,
           processing_stage = $4,
           lease_token = null,
           lease_until = null,
           available_at = clock_timestamp() + $5::int * interval '1 second',
           failure_code = $6
       where meeting_id = $1 and review_version = 2 and lease_token = $2 and lease_until > clock_timestamp()`,
      [
        input.meetingId,
        input.token,
        retry ? 'pending' : 'failed',
        retry ? 'synthesizing' : 'failed',
        RETRY_SECONDS,
        retry ? code : (input.outcome === 'retryable' ? 'attempts_exhausted' : code),
      ],
    );
    return { accepted: update.rowCount === 1 };
  });
}
