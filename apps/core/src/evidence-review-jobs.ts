import { randomUUID } from 'node:crypto';
import { CoreError } from '@ia/shared';
import type { PoolClient } from 'pg';
import type { Db } from './db.js';
import { requireEntitlement } from './entitlements.js';
import { isUuid } from './ids.js';
import {
  collectReferencedEventIds,
  validateReviewItems,
  validateReviewV2Output,
  type ReviewEvidenceEvent,
  type ReviewEvidenceSegment,
  type ValidatedReviewV2Output,
} from './review-evidence.js';
import {
  getReviewWorkerHealth,
  sanitizeReviewWorkerError,
} from './review-worker-health.js';
import {
  DEFAULT_MAX_CHUNKS_BUDGET,
  DEFAULT_RATE_LIMIT_MAX_REQUESTS,
  DEFAULT_RATE_LIMIT_WINDOW_MS,
  LEASE_SECONDS,
  MAX_ATTEMPTS,
  MAX_CHUNK_CHARS,
  MAX_CHUNK_EVENTS,
  MAX_CHUNKS_BUDGET_LIMIT,
  MAX_EVENT_CHARS,
  MAX_RATE_LIMIT_OWNERS,
  QUIET_SECONDS,
  RETRY_SECONDS,
  REVIEW_VERSION_V1,
  REVIEW_VERSION_V2,
  VALID_OUTCOMES,
  finishEvidenceReviewChunkSchema,
  finishEvidenceReviewSynthesisSchema,
  type ChunkBoundaryRow,
  type ClaimEvidenceReviewV2Options,
  type ClaimedChunkJobV2,
  type ClaimedJobV2,
  type ClaimedSynthesisJobV2,
  type FinishEvidenceReviewChunkInput,
  type FinishEvidenceReviewSynthesisInput,
  type LegacyCoverage,
  type OwnerStateRow,
  type PlannedChunk,
  type ProcessingStage,
  type QueryDb,
  type ReadEvidenceReviewOptions,
  type ReadyOrPartialV2,
  type ReadyV1,
  type RequestEvidenceReviewOptions,
  type ReviewStatus,
  type ReviewV2ChunkSummary,
  type ReviewV2Coverage,
  type ReviewV2Progress,
  type Scope,
} from './evidence-review-types.js';
import {
  computeExactCoverage,
  planEvidenceReviewChunks,
  reconstructChunkSegments,
  reconstructReferencedCoveredSegments,
} from './evidence-review-chunks.js';
import {
  COMMERCIAL_REVIEW_MAX_CHUNKS, commercialReview, hasReviewDispatch, hasReviewUsage,
  lockReviewOwner, reserveReviewRun, reviewCandidateGuard, type EvidenceReviewWorkerIdentity,
} from './review-usage.js';

export { authorizeEvidenceReviewCall, evidenceReviewWorkerClaimSchema } from './review-usage.js';

export {
  REVIEW_VERSION_V1,
  REVIEW_VERSION_V2,
  MAX_CHUNK_EVENTS,
  MAX_EVENT_CHARS,
  MAX_CHUNK_CHARS,
  DEFAULT_MAX_CHUNKS_BUDGET,
  MAX_CHUNKS_BUDGET_LIMIT,
  finishEvidenceReviewChunkSchema,
  finishEvidenceReviewSynthesisSchema,
  type ProcessingStage,
  type ReviewV2Coverage,
  type ReviewV2Progress,
  type ReviewV2ChunkSummary,
  type ReadyOrPartialV2,
  type ReviewStatusV2Pending,
  type ReviewStatusV2Failed,
  type ReviewStatus,
  type RequestEvidenceReviewOptions,
  type ReadEvidenceReviewOptions,
  type ClaimEvidenceReviewV2Options,
  type ClaimedChunkJobV2,
  type ClaimedSynthesisJobV2,
  type ClaimedJobV2,
  type FinishEvidenceReviewChunkInput,
  type FinishEvidenceReviewSynthesisInput,
} from './evidence-review-types.js';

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
       j.state as job_state, j.review_version, j.processing_stage, j.usage_id,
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


export async function readEvidenceReview(
  db: Db,
  a: Scope,
  enabled: boolean,
  options?: ReadEvidenceReviewOptions,
): Promise<ReviewStatus> {
  const row = await ownerState(db, a);
  if (commercialReview(db) && row.current && row.job_state === 'pending') {
    const { rowCount } = await db.query(
      `select 1 from usage_reservations r join access_grants g on g.id=r.grant_id
         where r.id=$1 and r.user_id=$2 and r.state='settled'
           and g.revoked_at is null and g.starts_at<=clock_timestamp() and g.ends_at>clock_timestamp()`,
      [row.usage_id, a.userId],
    );
    if (!rowCount) {
      row.job_state = 'failed';
      row.failure_code = 'access_denied';
    }
  }
  return publicState(db, row, enabled, options);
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

async function flagUnfundedReview(db: Db, client: QueryDb, row: OwnerStateRow, userId: string): Promise<void> {
  if (row.current && row.job_state === 'pending' && !(await hasReviewUsage(db, client, userId, row.usage_id))) {
    row.job_state = 'failed';
    row.failure_code = 'access_denied';
  }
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
      await lockReviewOwner(db, client, a.meetingId);
      await client.query('select id from meetings where id = $1 and user_id = $2 for update', [a.meetingId, a.userId]);
      const row = await ownerState(client, a);
      await flagUnfundedReview(db, client, row, a.userId);
      const status = await publicState(client, row, enabled);
      if (!enabled || status.state === 'ready' || status.state === 'pending' || status.state === 'not_applicable') return status;
      await requireEntitlement(db, client, a.userId);
      if (!(await sourceV1(client, a.meetingId)).events.length) return { state: 'empty' };
      const usageId = await reserveReviewRun(db, client, a.userId,
        row.current && row.review_version === REVIEW_VERSION_V1 ? row.usage_id : null);
      await client.query('delete from evidence_review_chunks where meeting_id = $1', [a.meetingId]);
      await client.query(
        `insert into evidence_review_jobs (meeting_id, closed_at, input_revision, state, review_version, processing_stage, usage_id)
         values ($1, $2, $3, 'pending', 1, 'legacy', $4) on conflict (meeting_id) do update
         set closed_at = excluded.closed_at, input_revision = excluded.input_revision, state = 'pending',
             review_version = 1, processing_stage = 'legacy', usage_id = excluded.usage_id,
             attempts = 0, available_at = clock_timestamp(), lease_token = null, lease_until = null,
             result = null, failure_code = null, total_eligible_events = 0, excluded_events = 0,
             planned_chunks = 0, completed_chunks = 0, covered_events = 0, covered_segments = 0, total_segments = 0`,
        [a.meetingId, row.closed_at, row.revision, usageId],
      );
      return { state: 'pending' };
    });
  }

  // Review v2 flow.
  return transaction(db, async (client) => {
    await lockReviewOwner(db, client, a.meetingId);
    await client.query('select id from meetings where id = $1 and user_id = $2 for update', [a.meetingId, a.userId]);
    const row = await ownerState(client, a);
    if (row.state !== 'closed') return { state: 'not_applicable' };
    if (!enabled) return { state: 'unavailable' };

    await flagUnfundedReview(db, client, row, a.userId);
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

    await requireEntitlement(db, client, a.userId);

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

    const maxBudget = commercialReview(db) ? COMMERCIAL_REVIEW_MAX_CHUNKS : MAX_CHUNKS_BUDGET_LIMIT;
    const requestedBudget = Math.max(
      1,
      Math.min(maxBudget, Math.floor(options.maxChunksBudget ?? DEFAULT_MAX_CHUNKS_BUDGET)),
    );

    // Case A: User-controlled continuation of a partial v2 review without losing completed chunks.
    if (isCurrentV2 && row.job_state === 'partial' && options.continuePartial) {
      const addChunks = Math.max(
        1,
        Math.min(maxBudget, Math.floor(options.additionalChunks ?? requestedBudget)),
      );
      const currentBudget = row.max_chunks_budget ?? DEFAULT_MAX_CHUNKS_BUDGET;
      const plannedChunks = row.planned_chunks ?? 0;
      const nextBudget = Math.min(plannedChunks, Math.min(maxBudget, currentBudget + addChunks));
      if (nextBudget <= currentBudget && row.result) {
        return row.result;
      }

      const usageId = await reserveReviewRun(db, client, a.userId);
      await client.query(
        `update evidence_review_jobs
         set state = 'pending',
             processing_stage = 'chunking',
             max_chunks_budget = $2,
             usage_id = $3,
             attempts = 0,
             available_at = clock_timestamp(),
             lease_token = null,
             lease_until = null,
             failure_code = null
         where meeting_id = $1`,
        [a.meetingId, nextBudget, usageId],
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
        const effectiveBudget = commercialReview(db)
          ? Math.min(maxBudget, row.max_chunks_budget ?? requestedBudget)
          : Math.max(row.max_chunks_budget ?? DEFAULT_MAX_CHUNKS_BUDGET, requestedBudget);
        const usageId = await reserveReviewRun(db, client, a.userId, row.usage_id);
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
               usage_id = $3,
               attempts = 0,
               available_at = clock_timestamp(),
               lease_token = null,
               lease_until = null,
               failure_code = null
           where meeting_id = $1`,
          [a.meetingId, effectiveBudget, usageId],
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

    const usageId = await reserveReviewRun(db, client, a.userId);
    await client.query('delete from evidence_review_chunks where meeting_id = $1', [a.meetingId]);
    await client.query(
      `insert into evidence_review_jobs (
         meeting_id, closed_at, input_revision, state, review_version, processing_stage,
         total_eligible_events, excluded_events, planned_chunks, completed_chunks,
         covered_events, covered_segments, total_segments, max_chunks_budget,
         attempts, available_at, lease_token, lease_until, result, failure_code, usage_id
       )
       values ($1, $2, $3, 'pending', 2, 'queued', $4, $5, $6, 0, 0, 0, $7, $8, 0, clock_timestamp(), null, null, null, null, $9)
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
             usage_id = excluded.usage_id,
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
        usageId,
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
export async function claimEvidenceReview(db: Db, identity?: EvidenceReviewWorkerIdentity) {
  const commercial = commercialReview(db);
  const guard = reviewCandidateGuard(db, identity, 3);
  return transaction(db, async (client) => {
    const { rows: [job] } = await client.query<{ meetingId: string; closureId: string; inputRevision: string }>(
      `select m.id as "meetingId", j.closed_at::text as "closureId", j.input_revision::text as "inputRevision"
       from evidence_review_jobs j join meetings m on m.id = j.meeting_id
       join users u on u.id = m.user_id left join allowed_emails ae on ae.email = u.email
       where m.state = 'closed' and m.ended_at = j.closed_at and m.evidence_revision = j.input_revision
         and j.review_version = 1
         and j.state = 'pending' and j.available_at <= clock_timestamp() and j.attempts < $1
         and (j.lease_until is null or j.lease_until <= clock_timestamp())
         and greatest(m.ended_at, m.last_event_at) <= clock_timestamp() - $2::int * interval '1 second'
       ${guard.sql}
       order by j.available_at, m.id limit 1 ${commercial ? 'for no key update of u' : 'for update of m'} skip locked`,
      [MAX_ATTEMPTS, QUIET_SECONDS, ...guard.params],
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
    return { job: { ...job, token, ...(commercial ? { authorizationRequired: true as const } : {}), reviewVersion: REVIEW_VERSION_V1, ...await sourceV1(client, job.meetingId) } };
  });
}

type FinishV1 = { meetingId: string; token: string } & (
  { outcome: 'completed'; items: unknown } | { outcome: 'retryable' | 'failed' }
);

/** Legacy v1 worker finish: scoped strictly to review_version = 1. */
export async function finishEvidenceReview(db: Db, a: FinishV1): Promise<{ accepted: boolean }> {
  return transaction(db, async (client) => {
    const owner = await lockReviewOwner(db, client, a.meetingId);
    await client.query('select id from meetings where id = $1 for update', [a.meetingId]);
    const { rows: [job] } = await client.query<{ closureId: string; inputRevision: string; attempts: number; usage_id: string | null }>(
      `select j.usage_id, j.closed_at::text as "closureId", j.input_revision::text as "inputRevision", j.attempts
       from evidence_review_jobs j join meetings m on m.id = j.meeting_id
       join users u on u.id = m.user_id left join allowed_emails ae on ae.email = u.email
       where ($3::boolean or ae.email is not null) and m.id = $1 and m.state = 'closed' and m.ended_at = j.closed_at and m.evidence_revision = j.input_revision
         and j.review_version = 1
         and j.state = 'pending' and j.lease_token = $2 and j.lease_until > clock_timestamp()`,
      [a.meetingId, a.token, commercialReview(db)],
    );
    if (!job || (commercialReview(db) && (!owner || !(await hasReviewUsage(db, client, owner, job.usage_id))))) {
      return { accepted: false };
    }
    let result: ReadyV1 | null = null;
    if (a.outcome === 'completed') {
      if (commercialReview(db) && job.usage_id && !(await hasReviewDispatch(client, job.usage_id, a.token))) return { accepted: false };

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
  options?: ClaimEvidenceReviewV2Options & { identity?: EvidenceReviewWorkerIdentity },
): Promise<{ job: ClaimedJobV2 | null }> {
  const commercial = commercialReview(db);
  const guard = reviewCandidateGuard(db, options?.identity, 3);
  const authorization = commercial ? { authorizationRequired: true as const } : {};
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
       left join allowed_emails ae on ae.email = u.email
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
       ${guard.sql}
       order by c.available_at asc, c.meeting_id asc, c.ordinal asc
       limit 1
       ${commercial ? 'for no key update of u' : 'for update of c'} skip locked`,
      [MAX_ATTEMPTS, quietSeconds, ...guard.params],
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
            ...authorization,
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
       left join allowed_emails ae on ae.email = u.email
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
       ${guard.sql}
       order by j.available_at asc, m.id asc
       limit 1
       ${commercial ? 'for no key update of u' : 'for update of j'} skip locked`,
      [MAX_ATTEMPTS, quietSeconds, ...guard.params],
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
        ...authorization,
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
    const owner = await lockReviewOwner(db, client, input.meetingId);
    await client.query('select id from meetings where id = $1 for update', [input.meetingId]);
    const { rows: [chunk] } = await client.query<
      ChunkBoundaryRow & { chunkId: string; attempts: number; usage_id: string | null; closureId: string; inputRevision: string }
    >(
      `select j.usage_id, c.id as "chunkId", c.ordinal, c.attempts,
              j.closed_at::text as "closureId", j.input_revision::text as "inputRevision",
              c.start_at::text, c.start_event_id, c.start_segment_offset,
              c.end_at::text, c.end_event_id, c.end_segment_offset,
              c.event_count, c.segment_count, c.state
       from evidence_review_chunks c
       join evidence_review_jobs j on j.meeting_id = c.meeting_id
       join meetings m on m.id = j.meeting_id
       join users u on u.id = m.user_id
       left join allowed_emails ae on ae.email = u.email
       where ($6::boolean or ae.email is not null) and m.id = $1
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
      [input.meetingId, input.closureId, input.inputRevision, input.ordinal, input.token, commercialReview(db)],
    );
    if (!chunk || (commercialReview(db) && (!owner || !(await hasReviewUsage(db, client, owner, chunk.usage_id))))) {
      return { accepted: false };
    }

    if (input.outcome === 'completed') {
      if (commercialReview(db) && chunk.usage_id && !(await hasReviewDispatch(client, chunk.usage_id, input.token))) return { accepted: false };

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
    const owner = await lockReviewOwner(db, client, input.meetingId);
    await client.query('select id from meetings where id = $1 for update', [input.meetingId]);
    const { rows: [job] } = await client.query<{
      closureId: string;
      inputRevision: string;
      attempts: number; usage_id: string | null;
      total_eligible_events: number;
      excluded_events: number;
      planned_chunks: number;
      total_segments: number;
      max_chunks_budget: number;
    }>(
      `select j.usage_id, j.closed_at::text as "closureId", j.input_revision::text as "inputRevision", j.attempts,
              j.total_eligible_events, j.excluded_events, j.planned_chunks, j.total_segments, j.max_chunks_budget
       from evidence_review_jobs j
       join meetings m on m.id = j.meeting_id
       join users u on u.id = m.user_id
       left join allowed_emails ae on ae.email = u.email
       where ($5::boolean or ae.email is not null) and m.id = $1
         and m.state = 'closed'
         and m.ended_at = j.closed_at
         and m.evidence_revision = j.input_revision
         and j.review_version = 2
         and j.state = 'pending'
         and j.closed_at::text = $2
         and j.input_revision::text = $3
         and j.lease_token = $4
         and j.lease_until > clock_timestamp()`,
      [input.meetingId, input.closureId, input.inputRevision, input.token, commercialReview(db)],
    );
    if (!job || (commercialReview(db) && (!owner || !(await hasReviewUsage(db, client, owner, job.usage_id))))) {
      return { accepted: false };
    }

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

      const hasFindings = (value: ValidatedReviewV2Output | null | undefined) =>
        value && Object.values(value).some(items => items.length > 0);
      if (commercialReview(db) && job.usage_id
          && (hasFindings(validated) || budgetedChunks.some(chunk => hasFindings(chunk.result)))
          && !(await hasReviewDispatch(client, job.usage_id, input.token))) {
        return { accepted: false };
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
        canContinue: isPartial && job.max_chunks_budget < (commercialReview(db) ? COMMERCIAL_REVIEW_MAX_CHUNKS : MAX_CHUNKS_BUDGET_LIMIT),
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
