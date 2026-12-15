import { randomUUID } from 'node:crypto';
import { CoreError } from '@ia/shared';
import { z } from 'zod';
import { inAccountTransaction } from './account-access.js';
import { commercialPolicy } from './commercial-policy.js';
import type { Db } from './db.js';
import {
  assertUsageGrant, reserveInTransaction, reserveProviderBudgetInTransaction, settleInTransaction,
} from './entitlements.js';
import { MAX_ATTEMPTS, type QueryDb } from './evidence-review-types.js';
import { isUuid } from './ids.js';

export const COMMERCIAL_REVIEW_MAX_CHUNKS = 32;
const MAX_CALL_WINDOW_MS = 45_000;
const uuid = z.string().refine(isUuid);
const identity = z.strictObject({
  modelKey: z.string().min(1).max(160),
  provider: z.string().min(1).max(160),
  modelName: z.string().min(1).max(160),
});
export const evidenceReviewWorkerClaimSchema = z.strictObject({ identity: identity.optional() });
export type EvidenceReviewWorkerIdentity = z.infer<typeof identity>;

const authorizeInput = z.strictObject({
  meetingId: uuid,
  token: uuid,
  callIndex: z.number().int().min(0).lt(COMMERCIAL_REVIEW_MAX_CHUNKS),
  identity,
  usage: z.strictObject({
    inputTokens: z.number().int().min(0).max(10_000_000),
    outputTokens: z.number().int().min(0).max(10_000_000),
  }).optional(),
});

export function isReviewAccessDenied(error: unknown): boolean {
  return error instanceof CoreError && error.code === 'access_denied';
}

export function commercialReview(db: Db): boolean {
  return commercialPolicy(db).mode === 'commercial';
}

export async function hasReviewUsage(db: Db, client: QueryDb, userId: string, usageId: string | null): Promise<boolean> {
  if (!commercialReview(db)) return true;
  if (!usageId) return false;
  try {
    await assertUsageGrant(db, client, userId, usageId);
    return true;
  } catch (error) {
    if (isReviewAccessDenied(error)) return false;
    throw error;
  }
}

export async function reserveReviewRun(db: Db, client: QueryDb, userId: string,
  previousUsageId: string | null = null): Promise<string | null> {
  if (!commercialReview(db)) return null;
  if (previousUsageId && await hasReviewUsage(db, client, userId, previousUsageId)) return previousUsageId;
  const ticket = await reserveInTransaction(db, client, {
    userId, kind: 'review_jobs', operationKey: `evidence-review:${randomUUID()}`, costless: true,
  });
  if (!ticket || ticket.duplicate) throw new CoreError('access_denied');
  // The unit is a queued review run, not a model call. Actual outbound calls reserve separate costs.
  await settleInTransaction(client, userId, ticket.id, 1);
  return ticket.id;
}

/** Acquire the canonical owner lock before taking meeting/job locks (same order as account deletion). */
export async function lockReviewOwner(db: Db, client: QueryDb, meetingId: string): Promise<string | undefined> {
  if (!commercialReview(db)) return;
  const { rows: [owner] } = await client.query<{ user_id: string }>(
    'select u.id as user_id from users u join meetings m on m.user_id=u.id where m.id=$1 for no key update of u', [meetingId],
  );
  return owner?.user_id;
}

/**
 * Commercial candidates must have a current durable run reservation and the worker's enabled,
 * entitled text model. Legacy worker claims cannot request commercial prompts.
 */
export function reviewCandidateGuard(db: Db, worker: EvidenceReviewWorkerIdentity | undefined, firstParameter: number) {
  if (!commercialReview(db)) {
    return { sql: 'and ae.email is not null', params: [] };
  }
  if (!worker) return { sql: 'and false', params: [] };
  const { costs, policyVersion } = commercialPolicy(db);
  if (!Object.hasOwn(costs, worker.modelKey) || !costs['@review']) return { sql: 'and false', params: [] };
  const modelKey = firstParameter;
  const provider = firstParameter + 1;
  const model = firstParameter + 2;
  const consent = firstParameter + 3;
  return {
    sql: `and exists (
      select 1 from usage_reservations r
      join access_grants g on g.id=r.grant_id and g.user_id=r.user_id
      join account_access a on a.user_id=r.user_id
      join catalog_models cm on cm.key=$${modelKey} and cm.provider=$${provider} and cm.model=$${model}
      where r.id=j.usage_id and r.user_id=m.user_id and r.kind='review_jobs' and r.state='settled'
      and g.revoked_at is null and g.starts_at<=clock_timestamp() and g.ends_at>clock_timestamp()
      and g.snapshot->'modelKeys' ? cm.key and a.state='active' and a.verified_at is not null
      and a.consent_version=$${consent} and cm.enabled and cm.kind='text' and cm.provider not in ('fake','codex-local')
    )`,
    params: [worker.modelKey, worker.provider, worker.modelName, policyVersion],
  };
}

interface LeasedReviewCall {
  user_id: string;
  usage_id: string;
  lease_until: Date;
  grant_ends: Date;
  max_chunks_budget: number;
  review_version: 1 | 2;
  chunk_ordinal: number | null;
}

/** Limits cost and fences every actual outbound model call, including each synthesis reduction. */
export async function authorizeEvidenceReviewCall(db: Db, rawInput: unknown): Promise<{ permitUntil: string | null }> {
  const input = authorizeInput.parse(rawInput);
  if (!commercialReview(db)) return { permitUntil: null };
  const guard = reviewCandidateGuard(db, input.identity, 3);
  try {
    return await inAccountTransaction(db, async client => {
      await lockReviewOwner(db, client, input.meetingId);
      const { rows: [leased] } = await client.query<LeasedReviewCall>(
        `select m.user_id,j.usage_id,j.max_chunks_budget,g.ends_at as grant_ends,
           coalesce(c.lease_until,j.lease_until) as lease_until,
           j.review_version, c.ordinal as chunk_ordinal
         from meetings m join evidence_review_jobs j on j.meeting_id=m.id
         join usage_reservations r on r.id=j.usage_id
         join access_grants g on g.id=r.grant_id
         left join evidence_review_chunks c on c.meeting_id=m.id and c.closed_at=j.closed_at and c.input_revision=j.input_revision
           and c.review_version=2 and c.ordinal<j.max_chunks_budget and c.lease_token=$2 and c.state='processing'
         where m.id=$1 and m.state='closed' and m.ended_at=j.closed_at and m.evidence_revision=j.input_revision
           and j.state='pending' and ((c.id is not null and j.review_version=2 and c.lease_until>clock_timestamp())
             or (j.lease_token=$2 and j.lease_until>clock_timestamp()
               and (j.review_version=1 or j.processing_stage='synthesizing')))
           ${guard.sql} for update of m,j`, [input.meetingId, input.token, ...guard.params],
      );
      if (!leased || !(await hasReviewUsage(db, client, leased.user_id, leased.usage_id))) return { permitUntil: null };
      if (input.usage) {
        await client.query(
          `update evidence_review_provider_calls set actual_input_tokens=$6,actual_output_tokens=$7
           where meeting_id=$1 and usage_id=$2 and lease_token=$3 and call_index=$4 and model_key=$5
           and actual_input_tokens is null and actual_output_tokens is null`,
          [input.meetingId, leased.usage_id, input.token, input.callIndex, input.identity.modelKey,
            input.usage.inputTokens, input.usage.outputTokens],
        );
        return { permitUntil: null };
      }
      const synthesis = leased.review_version === 2 && leased.chunk_ordinal === null;
      const maxCalls = synthesis ? Math.min(leased.max_chunks_budget, COMMERCIAL_REVIEW_MAX_CHUNKS) : 1;
      if (input.callIndex >= maxCalls) return { permitUntil: null };
      // Negative ordinals distinguish v1 and synthesis from actual chunks (which start at zero).
      const ordinal = leased.chunk_ordinal ?? (synthesis ? -1 : -2);
      const maxTotal = leased.review_version === 1 ? MAX_ATTEMPTS
        : Math.min(leased.max_chunks_budget, COMMERCIAL_REVIEW_MAX_CHUNKS) * 2 * MAX_ATTEMPTS;
      const { rows: [counts] } = await client.query<{ total: number; lease: number; previousAttempts: number }>(
        `select count(*)::int as total, count(*) filter (where lease_token=$2)::int as lease,
           count(distinct lease_token) filter (where stage_ordinal=$3 and lease_token<>$2)::int as "previousAttempts"
         from evidence_review_provider_calls where usage_id=$1`, [leased.usage_id, input.token, ordinal],
      );
      // Losing a permit or result doesn't undo a possible paid request. Manual resume is still
      // subject to the same durable per-stage attempt cap, even when work-queue leases are reset.
      if (!counts || counts.lease !== input.callIndex || counts.previousAttempts >= MAX_ATTEMPTS ||
          counts.total >= maxTotal) return { permitUntil: null };

      const now = new Date();
      const deadline = Math.min(now.getTime() + MAX_CALL_WINDOW_MS, leased.lease_until.getTime(), leased.grant_ends.getTime());
      if (deadline <= now.getTime()) return { permitUntil: null };
      const policy = commercialPolicy(db);
      const cost = Math.max(policy.costs[input.identity.modelKey]!, policy.costs['@review']!);
      await reserveProviderBudgetInTransaction(client, now, cost, policy.dailyBudgetMicros);
      await client.query(
        `insert into evidence_review_provider_calls
           (meeting_id,usage_id,lease_token,call_index,stage_ordinal,model_key,provider,estimated_micros,created_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [input.meetingId, leased.usage_id, input.token, input.callIndex, ordinal,
          input.identity.modelKey, input.identity.provider, cost, now],
      );
      return { permitUntil: new Date(deadline).toISOString() };
    });
  } catch (error) {
    if (isReviewAccessDenied(error)) return { permitUntil: null };
    throw error;
  }
}

export async function hasReviewDispatch(client: QueryDb, usageId: string, token: string): Promise<boolean> {
  return Boolean((await client.query(
    'select 1 from evidence_review_provider_calls where usage_id=$1 and lease_token=$2 limit 1', [usageId, token],
  )).rowCount);
}
