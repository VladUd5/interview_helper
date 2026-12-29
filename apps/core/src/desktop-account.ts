import { nextMeetingGoal, preflightMeeting } from './meeting-permissions.js';
import { createHash } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { CoreError, type DesktopContext, type DesktopHistoryResponse,
  type DesktopHistoryDetailResponse, type DesktopMeetingSummary, type MeetingEvent } from '@ia/shared';
import type { Db } from './db.js';
import { isUuid } from './ids.js';
import {
  acceptAccountConsent, assertAccountAccess, authenticateAccount, bearerToken, consentBodyVersionMax, readAccountAccess,
  revokeAccountSessions, type AuthenticatedAccount,
} from './account-access.js';
import { commercialPolicy } from './commercial-policy.js';
import { readDesktopBilling, type BillingDeps } from './billing.js';
import { readDesktopSummary } from './desktop-summaries.js';
import {
  MAX_CHUNKS_BUDGET_LIMIT,
  continueEvidenceReview,
  readEvidenceReview,
  readEvidenceReviewChunks,
  requestEvidenceReviewV2,
} from './evidence-review-jobs.js';
import { readDesktopAnswerFragment } from './desktop-documents.js';
import { getSemanticConsent, listDocuments } from './documents.js';
import type { EmbeddingProvider } from './embedding-provider.js';
import { listCatalog } from './catalog.js';
import { readModelLatency, readSpeechLatency } from './latency.js';
import { getModelEstimate } from './model-estimates.js';
import { getDualAnswer, getModelChoices, getReasoningChoices, setDualAnswer, setModel, setReasoning } from './settings.js';
import {
  MAX_CONTEXT_CHARS,
  MAX_CONTEXT_TITLE_CHARS,
  activateContext,
  listContextChoices,
  upsertLocalContext,
} from './contexts.js';

export const DESKTOP_ACCOUNT_PREFIX = '/desktop/v1';
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const uuid = z.string().refine(isUuid);
const pageQuery = z.object({
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.number().int().min(1).max(MAX_LIMIT)).optional(),
  cursor: z.string().min(1).max(512).regex(/^[A-Za-z0-9_-]+$/).optional(),
}).strict();
const chunksQuery = z.object({
  offset: z.string().regex(/^\d{1,4}$/).transform(Number).pipe(z.number().int().min(0).max(5000)).optional(),
  limit: z.string().regex(/^\d{1,2}$/).transform(Number).pipe(z.number().int().min(1).max(50)).optional(),
}).strict();
const reviewRequestBody = z.object({
  continuePartial: z.boolean().optional(),
  maxChunksBudget: z.number().int().min(1).max(MAX_CHUNKS_BUDGET_LIMIT).optional(),
  additionalChunks: z.number().int().min(1).max(MAX_CHUNKS_BUDGET_LIMIT).optional(),
}).strict();
const continueReviewBody = z.object({
  additionalChunks: z.number().int().min(1).max(MAX_CHUNKS_BUDGET_LIMIT).optional(),
}).strict();
const cursorSchema = z.tuple([z.literal(1), z.string(), uuid, z.iso.datetime({ precision: 6 }), uuid]);
type QueryDb = Pick<Db, 'query'>;
type MeetingRow = { id: string; title: string; started_at: Date; ended_at: Date | null; state: 'active' | 'closed' };

export interface ModelReconciliationNotice {
  kind: 'speech' | 'text' | 'vision';
  previousKey: string;
  fallbackKey: string | null;
  reason: 'disabled' | 'missing' | 'wrong_kind';
}

export interface DesktopAccountPluginOptions {
  billing?: BillingDeps;
  db: Db;
  evidenceReviewEnabled: boolean;
  signer: { jwks(): { keys: object[] } };
  now?: () => number;
  embeddingProvider?: EmbeddingProvider;
  reviewWorkerHeartbeatTtlSeconds?: number;
  onInvalidateActiveSession?: (userId?: string) => void;
}

async function readDesktopModels(db: Db, userId: string) {
  const catalog = await listCatalog(db);
  const [choices, dualAnswer, reasoningChoices] = await Promise.all([
    getModelChoices(db, userId), getDualAnswer(db, userId), getReasoningChoices(db, userId),
  ]);
  const [{ rows }, latencyModels, speechLatency] = await Promise.all([
    db.query<{ name: string; model_key: string }>('select name, model_key from app_defaults'),
    readModelLatency(db),
    catalog.some((m) => m.enabled && m.kind === 'speech' && m.provider === 'nexara') ? readSpeechLatency(db) : undefined,
  ]);
  const defaults = new Map(rows.map((row) => [row.name, row.model_key]));
  const models = catalog.map((model) => {
    const est = model.kind !== 'speech' ? getModelEstimate(model.model) : null;
    return {
      key: model.key, kind: model.kind, title: model.title, provider: model.provider, reasoning: model.reasoning,
      enabled: model.enabled !== false, features: model.features,
      ...(model.fallbacks.length ? { fallbacks: model.fallbacks } : {}),
      ...(est ? { supportedEfforts: [...est.supportedEfforts], estimatedTtftMs: { ...est.estimatedTtftMs } } : {}),
      ...(model.kind !== 'speech' && model.provider !== 'fake' && model.medianFirstTokenMs !== null &&
        Number.isFinite(model.medianFirstTokenMs) && model.medianFirstTokenMs >= 0
        ? { medianFirstTokenMs: model.medianFirstTokenMs } : {}),
    };
  });
  const applicable = (kind: 'speech' | 'text' | 'vision', key: string | null | undefined): string | null =>
    models.find((model) => model.key === key && model.kind === kind && model.enabled !== false)?.key ?? null;
  const saved = {
    speech: applicable('speech', choices.speech),
    text: applicable('text', choices.text),
    vision: applicable('vision', choices.vision),
    fast: applicable('text', choices.fast),
  };
  const resolvedDefaults = {
    speech: applicable('speech', defaults.get('speech')),
    text: applicable('text', defaults.get('text')),
    vision: applicable('vision', defaults.get('vision')),
    fast: applicable('text', defaults.get('fast')),
  };
  const unavailable = (['speech', 'text', 'vision'] as const).filter((kind) => choices[kind] && !saved[kind]);
  const reconciliationNotices: ModelReconciliationNotice[] = unavailable.map((kind) => {
    const previousKey = choices[kind]!;
    const entry = models.find((model) => model.key === previousKey);
    const reason: ModelReconciliationNotice['reason'] = !entry
      ? 'missing'
      : entry.kind !== kind
        ? 'wrong_kind'
        : 'disabled';
    return { kind, previousKey, fallbackKey: resolvedDefaults[kind], reason };
  });
  const enabledModels = models.filter((model) => model.enabled !== false);
  return {
    dualAnswer,
    choices: saved,
    reasoningChoices,
    ...(unavailable.length ? { unavailable, reconciliationNotices } : {}),
    defaults: resolvedDefaults,
    models: enabledModels,
    latency: { models: Object.fromEntries(enabledModels.flatMap(model => latencyModels[model.key]
      ? [[model.key, latencyModels[model.key]]] : [])),
      ...(speechLatency ? { speech: speechLatency } : {}),
      updatedAt: [...Object.values(latencyModels).flatMap(value => [value.ttft?.measuredAt, value.apiRtt?.measuredAt]),
        ...Object.values(speechLatency ?? {}).map((metric) => metric.measuredAt)]
        .filter((at): at is string => Boolean(at)).sort().at(-1) ?? null },
  };
}

/** Single SQL snapshot: unrelated owners cannot invalidate this revision. Safe inside a transaction. */
export async function readDesktopContext(db: QueryDb, userId: string): Promise<DesktopContext> {
  const { rows: [row] } = await db.query<{ title: string | null; revision_input: string }>(
    `select case when jsonb_typeof(c.fields->'title') = 'string' and length(trim(c.fields->>'title')) > 0
                   then left(trim(c.fields->>'title'), 200)
                 when length(trim(coalesce(c.text, ''))) > 0 or cardinality(c.terms) > 0 then 'Контекст с сайта'
                 else null end as title,
       jsonb_build_object('version', 1, 'owner', u.id, 'language', u.language,
         'settings', (select to_jsonb(s) - 'user_id' from user_settings s where s.user_id = u.id),
         'context', case when c.id is null then null else to_jsonb(c) - 'user_id' end,
         'documents', coalesce((select jsonb_agg(jsonb_build_array(d.id, d.name, d.format, d.digest, d.state) order by d.id)
                                from documents d where d.user_id = u.id), '[]'::jsonb),
         'defaults', coalesce((select jsonb_agg(to_jsonb(a) order by a.name) from app_defaults a), '[]'::jsonb),
         'models', coalesce((select jsonb_agg(to_jsonb(m) - 'median_first_token_ms' order by m.key)
                             from catalog_models m where m.enabled), '[]'::jsonb))::text as revision_input
     from users u left join contexts c on c.user_id = u.id and c.active where u.id = $1`, [userId]);
  if (!row) throw new CoreError('not_found');
  return { title: row.title, revision: createHash('sha256').update(row.revision_input).digest('base64url') };
}

async function readContextPicker(db: Db, userId: string) {
  const client = await db.connect();
  try {
    // A revision from another selection must never be paired with a stale list.
    await client.query('begin isolation level repeatable read read only');
    const context = await readDesktopContext(client, userId);
    const contexts = await listContextChoices(client, userId);
    await client.query('commit');
    return { context, contexts };
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

function summary(row: MeetingRow): DesktopMeetingSummary {
  return { id: row.id, title: row.title, startedAt: row.started_at.toISOString(),
    endedAt: row.ended_at?.toISOString() ?? null, state: row.state };
}

function decodeCursor(cursor: string | undefined, scope: string, ownerId: string): [string | null, string | null] {
  if (!cursor) return [null, null];
  try {
    const [version, cursorScope, owner, at, id] = cursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    if (version !== 1 || cursorScope !== scope || owner !== ownerId) throw new Error('scope');
    return [at, id];
  } catch { throw new CoreError('invalid', 'Неверный курсор'); }
}

const encodeCursor = (scope: string, owner: string, at: string, id: string): string =>
  Buffer.from(JSON.stringify([1, scope, owner, at, id])).toString('base64url');

export async function listDesktopHistory(db: QueryDb, ownerId: string, rawQuery: unknown): Promise<DesktopHistoryResponse> {
  const { limit = DEFAULT_LIMIT, cursor } = pageQuery.parse(rawQuery);
  const [at, id] = decodeCursor(cursor, 'history', ownerId);
  const { rows } = await db.query<MeetingRow & { cursor_at: string }>(
    `select id, title, started_at, ended_at, state,
       to_char(started_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at
     from meetings where user_id = $1 and ($2::timestamptz is null or (started_at, id) < ($2::timestamptz, $3::uuid))
     order by started_at desc, id desc limit $4`, [ownerId, at, id, limit + 1]);
  const last = rows[limit - 1];
  return { meetings: rows.slice(0, limit).map(summary),
    nextCursor: rows.length > limit && last ? encodeCursor('history', ownerId, last.cursor_at, last.id) : null };
}

export async function readDesktopHistory(db: QueryDb, ownerId: string, meetingId: string,
  rawQuery: unknown): Promise<DesktopHistoryDetailResponse> {
  const { limit = DEFAULT_LIMIT, cursor } = pageQuery.parse(rawQuery);
  const scope = `events:${meetingId}`;
  const [at, id] = decodeCursor(cursor, scope, ownerId);
  const { rows: [meeting] } = await db.query<MeetingRow>(
    'select id, title, started_at, ended_at, state from meetings where id = $1 and user_id = $2', [meetingId, ownerId]);
  if (!meeting) throw new CoreError('not_found');
  const { rows } = await db.query<{ id: string; at: string; type: MeetingEvent['type']; payload: object; cursor_at: string }>(
    `select e.id, round(extract(epoch from e.at) * 1000) as at, e.type, e.payload,
       to_char(e.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at
     from meeting_events e join meetings m on m.id = e.meeting_id
     where m.id = $1 and m.user_id = $2 and ($3::timestamptz is null or (e.at, e.id) > ($3::timestamptz, $4::uuid))
     order by e.at, e.id limit $5`, [meetingId, ownerId, at, id, limit + 1]);
  const last = rows[limit - 1];
  return { meeting: summary(meeting),
    events: rows.slice(0, limit).map((e) => ({ ...e.payload, id: e.id, meetingId, at: Number(e.at), type: e.type }) as MeetingEvent),
    nextCursor: rows.length > limit && last ? encodeCursor(scope, ownerId, last.cursor_at, last.id) : null };
}

export async function deleteDesktopHistory(db: Db, ownerId: string, meetingId: string): Promise<{ deleted: true }> {
  const client = await db.connect();
  try {
    await client.query('begin');
    // Use the same lock order as desktop lifecycle commands before scrubbing their receipts.
    await client.query('select id from users where id = $1 for update', [ownerId]);
    const { rows: [meeting] } = await client.query<{ state: string }>(
      'select state from meetings where id = $1 and user_id = $2 for update', [meetingId, ownerId]);
    if (!meeting) throw new CoreError('not_found');
    if (meeting.state !== 'closed') throw new CoreError('not_resumable', 'Сначала завершите встречу.');
    await client.query(`insert into desktop_history_file_deletions (meeting_id) values ($1) on conflict do nothing`, [meetingId]);
    // Keep a tombstone to prevent a retry of the original start from creating a replacement meeting.
    await client.query(`update desktop_session_operations set result = '{"deleted":true}'::jsonb
      where user_id = $2 and coalesce(result->'meeting'->>'meetingId', result->>'meetingId') = ($1::uuid)::text`,
    [meetingId, ownerId]);
    await client.query('delete from files where meeting_id = $1', [meetingId]);
    await client.query('delete from meeting_events where meeting_id = $1', [meetingId]);
    await client.query('delete from meetings where id = $1 and user_id = $2', [meetingId, ownerId]);
    await client.query('commit');
    return { deleted: true };
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}

async function readDesktopHistoryTurn(db: QueryDb, ownerId: string, meetingId: string, turnId: string): Promise<{ answer: MeetingEvent | null }> {
  const { rows: [row] } = await db.query<{ answer: MeetingEvent | null }>(
    `select (select e.payload || jsonb_build_object('id', e.id, 'meetingId', e.meeting_id,
         'at', round(extract(epoch from e.at) * 1000), 'type', e.type)
       from meeting_events e where e.meeting_id = m.id and e.type = 'answer' and e.payload->>'turnId' = $3
       order by e.at desc, e.id desc limit 1) as answer
     from meetings m where m.id = $1 and m.user_id = $2`, [meetingId, ownerId, turnId]);
  if (!row) throw new CoreError('not_found');
  return row;
}

/** Shared owner/meeting/event-scoped projection used by desktop and cabinet history. */
export async function readDesktopHistoryEvent(db: QueryDb, ownerId: string, meetingId: string,
  eventId: string): Promise<{ event: MeetingEvent }> {
  const { rows: [event] } = await db.query<{
    id: string; meeting_id: string; type: MeetingEvent['type']; payload: object; at: string;
  }>(
    `select e.id, e.meeting_id, e.type, e.payload, round(extract(epoch from e.at) * 1000) as at
     from meeting_events e join meetings m on m.id = e.meeting_id
     where m.user_id = $1 and e.meeting_id = $2 and e.id = $3`, [ownerId, meetingId, eventId]);
  if (!event) throw new CoreError('not_found');
  return { event: { ...event.payload, id: event.id, meetingId: event.meeting_id,
    type: event.type, at: Number(event.at) } as MeetingEvent };
}

export const desktopAccountPlugin: FastifyPluginAsync<DesktopAccountPluginOptions> =
  async (app, { db, signer, evidenceReviewEnabled, embeddingProvider, reviewWorkerHeartbeatTtlSeconds, onInvalidateActiveSession, now = Date.now, billing }) => {
    app.decorateRequest('desktopAccount', null);
    app.addHook('onRequest', async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      let account: AuthenticatedAccount | undefined;
      try {
        account = await authenticateAccount(db, signer.jwks(), bearerToken(req.headers.authorization), new Date(now()));
      } catch (error) {
        if (error instanceof CoreError && error.code === 'access_denied') {
          return reply.code(403).send({ error: 'forbidden', message: 'Нет доступа' });
        }
        throw error;
      }
      if (!account) return reply.code(401).send({ error: 'unauthorized', message: 'Войдите в приложение' });
      (req as typeof req & { desktopAccount: AuthenticatedAccount }).desktopAccount = account;
    });
    const session = (req: unknown): AuthenticatedAccount => (req as { desktopAccount: AuthenticatedAccount }).desktopAccount;
    const owner = (req: unknown): string => session(req).user.id;
    app.get('/billing', async (req) => readDesktopBilling(billing ?? { db, policy: commercialPolicy(db) }, owner(req)));
    app.get('/account/goal', async req => nextMeetingGoal(db, owner(req)));
    app.post('/account/preflight', { bodyLimit: 1024 }, async req =>
      preflightMeeting(db, session(req), req.body, new Date(now())));
    app.get('/account/access', async (req) => readAccountAccess(db, owner(req)));
    app.post('/account/consent', { bodyLimit: 1024 }, async (req) => {
      const { version } = z.object({ version: z.string().min(1).max(consentBodyVersionMax) }).strict().parse(req.body);
      return acceptAccountConsent(db, session(req), version, new Date(now()));
    });
    app.post('/account/logout', { bodyLimit: 1024 }, async (req) => {
      await revokeAccountSessions(db, session(req), false, new Date(now()));
      onInvalidateActiveSession?.(owner(req));
      return { ok: true };
    });
    app.get('/models', async (req) => readDesktopModels(db, owner(req)));
    app.put('/models', async (req) => {
      const { kind, key } = z.object({ kind: z.enum(['speech', 'text', 'vision', 'fast']), key: z.string().min(1).max(256).nullable() }).strict().parse(req.body);
      await setModel(db, owner(req), kind, key);
      return readDesktopModels(db, owner(req));
    });
    app.put('/settings/dual-answer', { bodyLimit: 1024 }, async (req) => {
      const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(req.body);
      await setDualAnswer(db, owner(req), enabled);
      return readDesktopModels(db, owner(req));
    });
    app.put('/settings/reasoning', { bodyLimit: 1024 }, async (req) => {
      const { kind, effort } = z.object({
        kind: z.enum(['fast', 'text', 'vision']),
        effort: z.enum(['off', 'low', 'medium']).nullable(),
      }).strict().parse(req.body);
      await setReasoning(db, owner(req), kind, effort);
      return readDesktopModels(db, owner(req));
    });
    app.get('/documents', async (req) => {
      const userId = owner(req);
      const [documents, consent] = await Promise.all([
        listDocuments(db, userId),
        getSemanticConsent(db, userId),
      ]);
      return {
        documents,
        semantic: {
          enabled: consent.enabled,
          updatedAt: consent.updatedAt?.toISOString() ?? null,
          providerEnabled: Boolean(embeddingProvider?.enabled),
          modelKey: embeddingProvider?.enabled ? embeddingProvider.modelKey : null,
        },
      };
    });
    app.get('/context', async (req) => ({ context: await readDesktopContext(db, owner(req)) }));
    app.get('/contexts', async (req) => readContextPicker(db, owner(req)));
    app.post('/contexts/:id/activate', async (req) => {
      const { id } = z.object({ id: uuid }).strict().parse(req.params);
      await activateContext(db, owner(req), id);
      return readContextPicker(db, owner(req));
    });
    app.post('/contexts/local', { bodyLimit: 128 * 1024 }, async (req) => {
      const body = z.object({
        title: z.string().min(1).max(MAX_CONTEXT_TITLE_CHARS),
        text: z.string().max(MAX_CONTEXT_CHARS),
      }).strict().parse(req.body);
      await upsertLocalContext(db, owner(req), body);
      return readContextPicker(db, owner(req));
    });
    app.get('/history', async (req) => listDesktopHistory(db, owner(req), req.query));
    app.get('/history/:meetingId', async (req) => {
      const { meetingId } = z.object({ meetingId: uuid }).parse(req.params);
      return readDesktopHistory(db, owner(req), meetingId, req.query);
    });
    app.get('/history/:meetingId/summary', async (req) => {
      const { meetingId } = z.object({ meetingId: uuid }).parse(req.params);
      return readDesktopSummary(db, { userId: owner(req), meetingId });
    });
    app.get('/history/:meetingId/review', async (req) => {
      const { meetingId } = z.object({ meetingId: uuid }).parse(req.params);
      return readEvidenceReview(
        db,
        { userId: owner(req), meetingId },
        evidenceReviewEnabled,
        { heartbeatTtlSeconds: reviewWorkerHeartbeatTtlSeconds },
      );
    });
    app.post('/history/:meetingId/review', { bodyLimit: 1024 }, async (req) => {
      if (commercialPolicy(db).mode === 'commercial') await assertAccountAccess(db, owner(req), { requireConsent: true });
      const { meetingId } = z.object({ meetingId: uuid }).parse(req.params);
      const body = req.body === undefined || req.body === null ? {} : reviewRequestBody.parse(req.body);
      const scope = { userId: owner(req), meetingId };
      if (body.continuePartial === true) {
        return continueEvidenceReview(db, scope, evidenceReviewEnabled, {
          additionalChunks: body.additionalChunks,
          heartbeatTtlSeconds: reviewWorkerHeartbeatTtlSeconds,
        });
      }
      if (body.continuePartial === undefined) {
        const current = await readEvidenceReview(db, scope, evidenceReviewEnabled, {
          heartbeatTtlSeconds: reviewWorkerHeartbeatTtlSeconds,
        });
        if (current.state === 'partial' && 'canContinue' in current && current.canContinue) {
          return continueEvidenceReview(db, scope, evidenceReviewEnabled, {
            additionalChunks: body.additionalChunks,
            heartbeatTtlSeconds: reviewWorkerHeartbeatTtlSeconds,
          });
        }
      }
      return requestEvidenceReviewV2(db, scope, evidenceReviewEnabled, {
        maxChunksBudget: body.maxChunksBudget,
        heartbeatTtlSeconds: reviewWorkerHeartbeatTtlSeconds,
      });
    });
    app.post('/history/:meetingId/review/continue', { bodyLimit: 1024 }, async (req) => {
      if (commercialPolicy(db).mode === 'commercial') await assertAccountAccess(db, owner(req), { requireConsent: true });
      const { meetingId } = z.object({ meetingId: uuid }).parse(req.params);
      const body = req.body === undefined || req.body === null ? {} : continueReviewBody.parse(req.body);
      return continueEvidenceReview(db, { userId: owner(req), meetingId }, evidenceReviewEnabled, {
        additionalChunks: body.additionalChunks,
        heartbeatTtlSeconds: reviewWorkerHeartbeatTtlSeconds,
      });
    });
    app.get('/history/:meetingId/review/chunks', async (req) => {
      const { meetingId } = z.object({ meetingId: uuid }).parse(req.params);
      const { offset, limit } = chunksQuery.parse(req.query);
      return readEvidenceReviewChunks(db, { userId: owner(req), meetingId }, { offset, limit });
    });
    app.get('/history/:meetingId/events/:eventId', async (req) => {
      const { meetingId, eventId } = z.object({ meetingId: uuid, eventId: uuid }).parse(req.params);
      return readDesktopHistoryEvent(db, owner(req), meetingId, eventId);
    });
    app.get('/history/:meetingId/turns/:turnId', async (req) => {
      const { meetingId, turnId } = z.object({ meetingId: uuid, turnId: uuid }).parse(req.params);
      return readDesktopHistoryTurn(db, owner(req), meetingId, turnId);
    });
    app.get('/history/:meetingId/turns/:turnId/material', async (req) => {
      const scope = z.object({ meetingId: uuid, turnId: uuid }).parse(req.params);
      const ref = z.object({ documentId: uuid, version: z.string().min(1).max(128),
        fragmentId: z.string().min(1).max(128) }).strict().parse(req.query);
      return readDesktopAnswerFragment(db, { userId: owner(req), ...scope, ...ref });
    });
    app.delete('/history/:meetingId', async (req) => {
      const { meetingId } = z.object({ meetingId: uuid }).parse(req.params);
      const userId = owner(req);
      const result = await deleteDesktopHistory(db, userId, meetingId);
      onInvalidateActiveSession?.(userId);
      return result;
    });
  };
