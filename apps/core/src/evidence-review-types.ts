import { z } from 'zod';
import type { Db } from './db.js';
import { isUuid } from './ids.js';
import {
  MAX_SEGMENT_CODE_POINTS,
  validateReviewItems,
  type ReviewEvidenceEvent,
  type ReviewEvidenceSegment,
  type ValidatedReviewV2Output,
} from './review-evidence.js';
import type {
  ReviewWorkerHealthSummary,
  ReviewWorkerModelStatus,
} from './review-worker-health.js';

export const REVIEW_VERSION_V1 = 1;
export const REVIEW_VERSION_V2 = 2;
export const MAX_CHUNK_EVENTS = 100;
export const MAX_EVENT_CHARS = MAX_SEGMENT_CODE_POINTS;
export const MAX_CHUNK_CHARS = 24_000;
export const DEFAULT_MAX_CHUNKS_BUDGET = 20;
export const MAX_CHUNKS_BUDGET_LIMIT = 200;
export const PLAN_PAGE_SIZE = 200;
export const QUIET_SECONDS = 5;
export const LEASE_SECONDS = 60;
export const MAX_ATTEMPTS = 3;
export const RETRY_SECONDS = 5;
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_RATE_LIMIT_MAX_REQUESTS = 10;
export const MAX_RATE_LIMIT_OWNERS = 4_096;

export const VALID_OUTCOMES = new Set(['done', 'cut', 'cancelled', 'superseded', 'failed']);

export type Scope = { userId: string; meetingId: string };
export type QueryDb = Pick<Db, 'query'>;

export type ProcessingStage = 'legacy' | 'queued' | 'chunking' | 'synthesizing' | 'partial' | 'ready' | 'failed';

export type LegacyCoverage = {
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

export type ReadyV1 = {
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

export interface OwnerStateRow {
  state: 'active' | 'closed';
  closed_at: string;
  revision: string;
  usage_id: string | null;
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

export interface PlannedChunk {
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

export interface ChunkBoundaryRow {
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
  authorizationRequired?: true;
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
  authorizationRequired?: true;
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
