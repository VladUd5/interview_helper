import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadCommercialPolicy, setCommercialPolicy, type CommercialPolicy } from '../src/commercial-policy.js';
import type { Db } from '../src/db.js';
import { QueryVectorCache, resolveQueryEmbeddingWithinBudget } from '../src/document-retrieval.js';
import {
  deleteDocument, indexNextDocument, indexNextSemanticDocument, searchCabinetDocuments, setSemanticConsent, uploadDocument,
} from '../src/documents.js';
import { buildEmbeddingModelKey, type EmbeddingProvider } from '../src/embedding-provider.js';
import { ensureTrial, readEntitlements } from '../src/entitlements.js';
import {
  authorizeEvidenceReviewCall, claimEvidenceReview, claimEvidenceReviewV2, continueEvidenceReview, finishEvidenceReview,
  finishEvidenceReviewChunk, finishEvidenceReviewSynthesis, requestEvidenceReview, requestEvidenceReviewV2,
} from '../src/evidence-review-jobs.js';
import { commercialTestEnv } from './helpers/commercial.js';
import { insertUser, testDb } from './helpers/db.js';

const reviewIdentity = { modelKey: 'review-text', provider: 'configured-review', modelName: 'review-model' };
const emptyOutput = { items: [], questionCoverage: [], observedGaps: [], practiceTopics: [] };
const signal = () => new AbortController().signal;
const vectors = [1, ...Array<number>(255).fill(0)];

function embeddingSpy() {
  const modelKey = buildEmbeddingModelKey('loopback');
  const provider = {
    enabled: true, dimensions: 256, maxBatchSize: 16, modelKey,
    budgetLimits: { maxRequestsPerDay: 20, maxTokensPerDay: 100_000, maxCostMicrosPerDay: 100_000,
      costMicrosPerMillionTokens: 20_000 },
    embed: vi.fn(async (inputs: readonly string[]) => ({
      modelKey, vectors: inputs.map(() => vectors), usage: { totalTokens: 12 },
    })),
    close: vi.fn(),
  } satisfies EmbeddingProvider;
  return provider;
}

describe('commercial document and evidence-review cost guards', () => {
  let db: Db, drop: (() => Promise<void>) | undefined, userId: string, policy: CommercialPolicy;

  beforeEach(async () => {
    ({ db, drop } = await testDb());
    userId = await insertUser(db, 'cost-owner');
    policy = loadCommercialPolicy(commercialTestEnv());
    policy.plans.trial.modelKeys.push(reviewIdentity.modelKey);
    policy.plans.trial.limits.embedding_requests = 2;
    policy.costs[reviewIdentity.modelKey] = 1000;
    policy.dailyBudgetMicros = 3000;
    setCommercialPolicy(db, policy);
    await db.query(`insert into account_access (user_id,state,verified_at,consent_version,consented_at,created_at,updated_at)
      values ($1,'active',now(),$2,now(),now(),now())`, [userId, policy.policyVersion]);
    await ensureTrial(db, userId, new Date(), policy);
    await db.query(`insert into catalog_models(key,kind,provider,model,title) values ($1,'text',$2,$3,'Test review route')`,
      [reviewIdentity.modelKey, reviewIdentity.provider, reviewIdentity.modelName]);
  });
  afterEach(async () => { await drop?.(); });

  function upload(text: string) {
    return uploadDocument(db, userId, { name: 'document.txt', format: 'txt', bytes: Buffer.from(text) });
  }

  async function closedMeeting(eventCount = 1) {
    const meetingId = randomUUID();
    const started = new Date(Date.now() - 120_000);
    const closed = new Date(Date.now() - 90_000);
    await db.query(`insert into meetings(id,user_id,title,started_at,ended_at,state,last_event_at)
      values($1,$2,'Review test',$3,$4,'closed',$4)`, [meetingId, userId, started, closed]);
    await db.query(`insert into meeting_events(id,meeting_id,at,type,payload)
      select event_id,$1,$2::timestamptz + event_offset * interval '1 ms','utterance',jsonb_build_object('text',$5::text,'lane','them')
      from unnest($3::uuid[],$4::int[]) as events(event_id,event_offset)`,
    [meetingId, started, Array.from({ length: eventCount }, () => randomUUID()),
      Array.from({ length: eventCount }, (_, i) => i), 'Reliable interview evidence. '.repeat(47)]);
    return { meetingId, userId };
  }

  it('serializes new documents against an active-count cap and makes duplicate upload/deletion release safe', async () => {
    const first = await upload('first');
    const contenders = await Promise.allSettled([upload('second'), upload('third')]);
    expect(contenders.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect((await upload('first')).id).toBe(first.id);
    expect((await readEntitlements(db, userId))?.remaining.document_count).toBe(0);
    expect(await deleteDocument(db, userId, first.id)).toBe(true);
    expect((await readEntitlements(db, userId))?.remaining.document_count).toBe(1);
    await expect(upload('replacement')).resolves.toMatchObject({ state: 'pending' });
  });

  it('charges every indexing/search dispatch once and falls back to lexical without calling the provider at exhaustion', async () => {
    const provider = embeddingSpy();
    await setSemanticConsent(db, userId, true);
    await upload('graph algorithms and test evidence');
    await indexNextDocument(db, signal(), { semanticModelKey: provider.modelKey });
    await indexNextSemanticDocument(db, provider, signal());
    expect(provider.embed).toHaveBeenCalledTimes(1);
    const cache = new QueryVectorCache();
    const opts = { embeddingProvider: provider, queryCache: cache, semanticBudgetMs: 2_000 };
    await searchCabinetDocuments(db, userId, 'graph', opts);
    await searchCabinetDocuments(db, userId, 'graph', opts);
    const denied = await searchCabinetDocuments(db, userId, 'algorithms', opts);
    expect(denied.mode).toBe('lexical');
    expect(provider.embed).toHaveBeenCalledTimes(2);
    expect((await db.query('select estimated_micros from provider_budget_days')).rows[0]?.estimated_micros).toBe('2000');
    expect((await db.query("select actual_input_tokens from usage_reservations where kind='embedding_requests'"))
      .rows.map(row => row.actual_input_tokens)).toEqual(['12', '12']);
  });

  it('does not cache an embedding after its grant is revoked in flight', async () => {
    const provider = embeddingSpy();
    await setSemanticConsent(db, userId, true);
    provider.embed.mockImplementationOnce(async () => {
      await db.query('update access_grants set revoked_at=now() where user_id=$1', [userId]);
      return { modelKey: provider.modelKey, vectors: [vectors], usage: { totalTokens: 12 } };
    });
    const cache = new QueryVectorCache();
    const result = await resolveQueryEmbeddingWithinBudget(db, userId, 'test query', provider, { budgetMs: 2_000, queryCache: cache });
    expect(result).toBeUndefined();
    expect(cache.size).toBe(0);
    expect(provider.embed).toHaveBeenCalledTimes(1);
  });

  it('requires a guarded worker and idempotent durable per-call cost on v1, rejects a late result after revocation', async () => {
    const scope = await closedMeeting();
    await expect(requestEvidenceReview(db, scope, true)).resolves.toMatchObject({ state: 'pending' });
    await expect(requestEvidenceReview(db, scope, true)).resolves.toMatchObject({ state: 'pending' });
    await expect(claimEvidenceReview(db)).resolves.toEqual({ job: null });
    await expect(claimEvidenceReview(db, { ...reviewIdentity, modelName: 'wrong' })).resolves.toEqual({ job: null });
    const { job } = await claimEvidenceReview(db, reviewIdentity);
    expect(job?.authorizationRequired).toBe(true);
    const call = { meetingId: scope.meetingId, token: job!.token, identity: reviewIdentity, callIndex: 0 };
    const concurrent = await Promise.all([authorizeEvidenceReviewCall(db, call), authorizeEvidenceReviewCall(db, call)]);
    expect(concurrent.filter(result => result.permitUntil)).toHaveLength(1);
    await authorizeEvidenceReviewCall(db, { ...call, usage: { inputTokens: 34, outputTokens: 6 } });
    await authorizeEvidenceReviewCall(db, { ...call, usage: { inputTokens: 55, outputTokens: 55 } });
    expect((await db.query('select actual_input_tokens,actual_output_tokens from evidence_review_provider_calls')).rows[0])
      .toEqual({ actual_input_tokens: '34', actual_output_tokens: '6' });
    expect((await db.query('select estimated_micros from provider_budget_days')).rows[0]?.estimated_micros).toBe('1000');
    await db.query('update access_grants set revoked_at=now() where user_id=$1', [userId]);
    await expect(finishEvidenceReview(db, { ...call, outcome: 'completed', items: [] })).resolves.toEqual({ accepted: false });
  });

  it('keeps one review unit and caps paid attempts durably across manually requeued v1 retries', async () => {
    const scope = await closedMeeting();
    policy.dailyBudgetMicros = 10_000;
    for (let attempt = 0; attempt < 4; attempt++) {
      await requestEvidenceReview(db, scope, true);
      const { job } = await claimEvidenceReview(db, reviewIdentity);
      const call = { meetingId: scope.meetingId, token: job!.token, identity: reviewIdentity, callIndex: 0 };
      const permit = await authorizeEvidenceReviewCall(db, call);
      expect(permit.permitUntil === null).toBe(attempt === 3);
      await finishEvidenceReview(db, { meetingId: scope.meetingId, token: job!.token, outcome: 'failed' });
    }
    expect((await db.query("select count(*)::int as n from usage_reservations where kind='review_jobs'")).rows[0]?.n).toBe(1);
    expect((await db.query('select count(*)::int as n from evidence_review_provider_calls')).rows[0]?.n).toBe(3);
  });

  it('applies quota to v2 continuation and budget to each chunk/synthesis invocation', async () => {
    const scope = await closedMeeting(30);
    await requestEvidenceReviewV2(db, scope, true, { maxChunksBudget: 1, requireWorkerOnline: false, bypassRateLimit: true });
    await expect(claimEvidenceReviewV2(db, { quietSeconds: 0 })).resolves.toEqual({ job: null });
    const chunk = (await claimEvidenceReviewV2(db, { identity: reviewIdentity, quietSeconds: 0 })).job;
    if (!chunk || chunk.stage !== 'chunk') throw new Error('Missing chunk');
    const call = { meetingId: scope.meetingId, token: chunk.token, identity: reviewIdentity, callIndex: 0 };
    expect((await authorizeEvidenceReviewCall(db, call)).permitUntil).not.toBeNull();
    const segment = chunk.segments[0]!;
    const output = { ...emptyOutput, items: [{ kind: 'topic', text: 'Evidence', evidence: [
      { eventId: segment.eventId, quote: 'Reliable interview evidence.' },
    ] }] };
    await expect(finishEvidenceReviewChunk(db, { meetingId: scope.meetingId, closureId: chunk.closureId,
      inputRevision: chunk.inputRevision, ordinal: chunk.ordinal, token: chunk.token, outcome: 'completed', output }))
      .resolves.toEqual({ accepted: true });
    const synthesis = (await claimEvidenceReviewV2(db, { identity: reviewIdentity, quietSeconds: 0 })).job;
    if (!synthesis || synthesis.stage !== 'synthesis') throw new Error('Missing synthesis');
    const finish = { meetingId: scope.meetingId, closureId: synthesis.closureId, inputRevision: synthesis.inputRevision,
      token: synthesis.token, outcome: 'completed' as const, output };
    await expect(finishEvidenceReviewSynthesis(db, finish)).resolves.toEqual({ accepted: false });
    policy.dailyBudgetMicros = 1000;
    await expect(authorizeEvidenceReviewCall(db, { ...call, token: synthesis.token })).resolves.toEqual({ permitUntil: null });
    policy.dailyBudgetMicros = 2000;
    expect((await authorizeEvidenceReviewCall(db, { ...call, token: synthesis.token })).permitUntil).not.toBeNull();
    await expect(finishEvidenceReviewSynthesis(db, finish)).resolves.toEqual({ accepted: true });
    await expect(continueEvidenceReview(db, scope, true, { requireWorkerOnline: false, bypassRateLimit: true }))
      .rejects.toMatchObject({ code: 'access_denied' });
    expect((await db.query('select count(*)::int as n from evidence_review_provider_calls')).rows[0]?.n).toBe(2);
  });
});
