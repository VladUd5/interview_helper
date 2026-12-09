import { z } from 'zod';
import type { Db } from './db.js';

export const MAX_REVIEW_WORKER_HEARTBEAT_TTL_SECONDS = 60;
export const DEFAULT_REVIEW_WORKER_HEARTBEAT_TTL_SECONDS = 60;
const STALE_RETENTION_SECONDS = 86_400;
const SAFE_ERROR_CODE_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/;
const WORKER_ID_PATTERN = /^[A-Za-z0-9_.:-]+$/;

export type ReviewWorkerModelStatus = 'verified' | 'unknown' | 'unavailable';

export const reviewWorkerHeartbeatSchema = z.strictObject({
  workerId: z.string().min(1).max(128).regex(WORKER_ID_PATTERN),
  protocolVersion: z.union([z.literal(1), z.literal(2)]),
  modelStatus: z.enum(['verified', 'unknown', 'unavailable']),
  lastError: z.string().max(64).regex(SAFE_ERROR_CODE_PATTERN).nullable().optional(),
});

export type ReviewWorkerHeartbeatInput = z.infer<typeof reviewWorkerHeartbeatSchema>;

export interface ReviewWorkerHeartbeatRecord {
  workerId: string;
  protocolVersion: 1 | 2;
  modelStatus: ReviewWorkerModelStatus;
  lastError: string | null;
  lastPollAt: string;
  updatedAt: string;
}

export interface ReviewWorkerHealthSummary {
  workerOnline: boolean;
  compatibleWorkerOnline: boolean;
  modelReady: boolean;
  modelStatus: ReviewWorkerModelStatus;
  activeWorkers: number;
  compatibleWorkers: number;
  maxProtocolVersion: number | null;
  lastPollAt: string | null;
  lastError: string | null;
}

type QueryDb = Pick<Db, 'query'>;

export function sanitizeReviewWorkerError(code: string | null | undefined): string | null {
  if (code === null || code === undefined) return null;
  const trimmed = code.trim().toLowerCase();
  if (!trimmed) return null;
  return SAFE_ERROR_CODE_PATTERN.test(trimmed) ? trimmed : 'worker_error';
}

function clampTtlSeconds(ttlSeconds?: number): number {
  if (ttlSeconds === undefined) return DEFAULT_REVIEW_WORKER_HEARTBEAT_TTL_SECONDS;
  if (!Number.isFinite(ttlSeconds)) return DEFAULT_REVIEW_WORKER_HEARTBEAT_TTL_SECONDS;
  return Math.max(1, Math.min(MAX_REVIEW_WORKER_HEARTBEAT_TTL_SECONDS, Math.floor(ttlSeconds)));
}

export async function recordReviewWorkerHeartbeat(
  db: QueryDb,
  rawInput: unknown,
): Promise<ReviewWorkerHeartbeatRecord> {
  const input = reviewWorkerHeartbeatSchema.parse(rawInput);
  const lastError = input.modelStatus === 'verified' ? null : sanitizeReviewWorkerError(input.lastError);

  const { rows: [row] } = await db.query<{
    worker_id: string;
    protocol_version: number;
    model_status: ReviewWorkerModelStatus;
    last_error: string | null;
    last_poll_at: Date;
    updated_at: Date;
  }>(
    `insert into review_worker_heartbeats (worker_id, protocol_version, last_poll_at, model_status, last_error, updated_at)
     values ($1, $2, clock_timestamp(), $3, $4, clock_timestamp())
     on conflict (worker_id) do update
       set protocol_version = excluded.protocol_version,
           last_poll_at = clock_timestamp(),
           model_status = excluded.model_status,
           last_error = excluded.last_error,
           updated_at = clock_timestamp()
     returning worker_id, protocol_version, model_status, last_error, last_poll_at, updated_at`,
    [input.workerId, input.protocolVersion, input.modelStatus, lastError],
  );

  // Best-effort bounded retention cleanup so stale worker IDs do not accumulate indefinitely.
  await db.query(
    `delete from review_worker_heartbeats
     where updated_at < clock_timestamp() - $1::int * interval '1 second'`,
    [STALE_RETENTION_SECONDS],
  );

  return {
    workerId: row!.worker_id,
    protocolVersion: row!.protocol_version === 2 ? 2 : 1,
    modelStatus: row!.model_status,
    lastError: row!.last_error,
    lastPollAt: row!.last_poll_at.toISOString(),
    updatedAt: row!.updated_at.toISOString(),
  };
}

export async function getReviewWorkerHealth(
  db: QueryDb,
  options?: { minProtocolVersion?: 1 | 2; ttlSeconds?: number },
): Promise<ReviewWorkerHealthSummary> {
  const minProtocolVersion = options?.minProtocolVersion ?? 2;
  const ttlSeconds = clampTtlSeconds(options?.ttlSeconds);

  const { rows } = await db.query<{
    protocol_version: number;
    model_status: ReviewWorkerModelStatus;
    last_error: string | null;
    last_poll_at: Date;
  }>(
    `select protocol_version, model_status, last_error, last_poll_at
     from review_worker_heartbeats
     where last_poll_at >= clock_timestamp() - $1::int * interval '1 second'
     order by last_poll_at desc`,
    [ttlSeconds],
  );

  const activeWorkers = rows.length;
  const compatible = rows.filter((row) => row.protocol_version >= minProtocolVersion);
  const compatibleWorkers = compatible.length;
  const maxProtocolVersion = rows.length > 0
    ? rows.reduce((max, row) => Math.max(max, row.protocol_version), 0)
    : null;
  const lastPollAt = compatible[0]?.last_poll_at.toISOString()
    ?? rows[0]?.last_poll_at.toISOString()
    ?? null;

  let modelStatus: ReviewWorkerModelStatus = 'unavailable';
  if (compatible.some((row) => row.model_status === 'verified')) {
    modelStatus = 'verified';
  } else if (compatible.some((row) => row.model_status === 'unknown')) {
    modelStatus = 'unknown';
  }

  const modelReady = compatibleWorkers > 0 && modelStatus === 'verified';
  const lastError = modelReady
    ? null
    : (compatible.find((row) => row.last_error !== null)?.last_error ?? null);

  return {
    workerOnline: activeWorkers > 0,
    compatibleWorkerOnline: compatibleWorkers > 0,
    modelReady,
    modelStatus,
    activeWorkers,
    compatibleWorkers,
    maxProtocolVersion,
    lastPollAt,
    lastError,
  };
}
