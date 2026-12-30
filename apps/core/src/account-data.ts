import { performance } from 'node:perf_hooks';
import { CoreError, meetingEventSchema } from '@ia/shared';
import { assertAccountAccess, assertAccountSession, type AuthenticatedAccount } from './account-access.js';
import type { Db } from './db.js';
import { isUuid } from './ids.js';

export { requestAccountDeletion } from './account-data-deletion.js';

const EXPORT_VERSION = 1;
const MAX_EXPORT_BYTES = 32 * 1024 * 1024;
const MAX_ROW_BYTES = 3 * 1024 * 1024;
const MAX_EXPORT_ROWS = 25_000;
const EXPORT_DEADLINE_MS = 10_000;
const PAGE_SIZE = 20;

export class AccountExportUnavailable extends Error {
  constructor() {
    super('Не удалось подготовить полную выгрузку. Повторите позже или обратитесь в поддержку.');
    this.name = 'AccountExportUnavailable';
  }
}

type JsonObject = Record<string, unknown>;
type Attachment = { filename: string; body: string };
type Scope = 'account' | 'meeting' | 'practice';
type Collection = { sql: string; params: string[]; pageSize?: number; clean?: (row: JsonObject) => JsonObject };
type ExportData = Record<string, Collection>;

const asObject = (value: unknown): JsonObject =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
const pick = (value: unknown, ...keys: string[]) => Object.fromEntries(
  Object.entries(asObject(value)).filter(([key]) => keys.includes(key)),
);
const list = (value: unknown) => Array.isArray(value) ? value as unknown[] : [];
const collection = (sql: string, params: string[], clean?: Collection['clean']): Collection => ({ sql, params, clean });

async function buildExport(
  db: Db, account: AuthenticatedAccount, scope: Scope, filename: string,
  data: ExportData, now: Date, target?: { table: 'meetings' | 'practice_sessions'; id: string },
): Promise<Attachment> {
  const deadline = performance.now() + EXPORT_DEADLINE_MS;
  const client = await db.connect().catch(() => { throw new AccountExportUnavailable(); });
  try {
    await client.query('begin isolation level repeatable read');
    await client.query("set local statement_timeout = '4s'");
    await client.query("set local time zone 'UTC'");
    // Prevent an export admitted before revocation from racing account erasure.
    await client.query('select id from users where id = $1 for key share nowait', [account.user.id]);
    await assertAccountAccess(db, account.user.id, { client });
    await assertAccountSession(db, client, account, now);
    if (target) {
      const state = target.table === 'meetings' ? 'closed' : 'completed';
      const found = await client.query(
        `select 1 from ${target.table} where user_id = $1 and id = $2 and state = $3`,
        [account.user.id, target.id, state],
      );
      if (!found.rowCount) throw new CoreError('not_found');
    }

    const parts = [JSON.stringify({ version: EXPORT_VERSION, scope, exportedAt: now.toISOString() }).slice(0, -1), ',"data":{'];
    let bytes = Buffer.byteLength(parts.join(''));
    let rowCount = 0;
    let first = true;
    for (const [name, { sql, params, clean, pageSize = PAGE_SIZE }] of Object.entries(data)) {
      const heading = `${first ? '' : ','}${JSON.stringify(name)}:[`;
      first = false;
      parts.push(heading);
      bytes += Buffer.byteLength(heading) + 1;
      let offset = 0;
      while (true) {
        if (performance.now() > deadline) throw new AccountExportUnavailable();
        // The snapshot and unique ORDER BY keys keep pages stable even while
        // events, document fragments, or practice turns are arriving.
        const { rows } = await client.query<{ line: string | null }>(
          `select case when octet_length(e.line) <= $${params.length + 3} then e.line end as line
           from (select row_to_json(p)::text as line
                 from (${sql} limit $${params.length + 1} offset $${params.length + 2}) p) e`,
          [...params, pageSize, offset, MAX_ROW_BYTES],
        );
        for (const { line } of rows) {
          if (line === null || ++rowCount > MAX_EXPORT_ROWS) throw new AccountExportUnavailable();
          const value = clean ? JSON.stringify(clean(JSON.parse(line) as JsonObject)) : line;
          bytes += Buffer.byteLength(value) + 1;
          if (bytes > MAX_EXPORT_BYTES) throw new AccountExportUnavailable();
          if (offset > 0) parts.push(',');
          parts.push(value);
          offset++;
        }
        if (rows.length < pageSize) break;
      }
      parts.push(']');
    }
    parts.push('}}');
    if (performance.now() > deadline || bytes + 2 > MAX_EXPORT_BYTES) throw new AccountExportUnavailable();
    await client.query('commit');
    return { filename, body: parts.join('') };
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    if (error instanceof CoreError || error instanceof AccountExportUnavailable) throw error;
    // A DB timeout, lock conflict, or interruption must not send a partial export.
    throw new AccountExportUnavailable();
  } finally {
    client.release();
  }
}

function cleanEvent(row: JsonObject): JsonObject {
  const payload = asObject(row.payload);
  const { payload: _, ...base } = row;
  if (base.type === 'request') return { ...base, ...pick(payload, 'epoch', 'turnId', 'kind', 'text', 'sourceQuestionId') };
  if (base.type === 'service') {
    const data = asObject(payload.data);
    return {
      ...base, ...pick(payload, 'epoch', 'kind'),
      data: {
        ...(typeof data.autoAnswer === 'boolean' ? { autoAnswer: data.autoAnswer } : {}),
        ...(typeof data.on === 'boolean' ? { on: data.on } : {}),
        ...(data.lane === 'me' || data.lane === 'them' ? { lane: data.lane } : {}),
        ...(typeof data.attempt === 'number' ? { attempt: data.attempt } : {}),
        ...(['user', 'node', 'silence', 'session_resume', 'node_restart'].includes(String(data.reason)) ? { reason: data.reason } : {}),
      },
    };
  }
  const parsed = meetingEventSchema.safeParse({ ...payload, ...base });
  if (parsed.success) return parsed.data;
  // Older records may predate required protocol fields. Preserve content,
  // never export opaque event payloads or storage keys as a fallback.
  return { ...base, ...pick(payload, 'epoch', 'lane', 'turnId', 'text', 'model', 'outcome', 'confidence', 'startSec', 'endSec', 'verdict', 'questionId') };
}

function cleanReview(row: JsonObject): JsonObject {
  const result = row.result;
  const { result: _, ...base } = row;
  if (result === null) return { ...base, result: null };
  if (base.kind === 'summary') return { ...base, result: typeof result === 'string' ? result : null };
  if (base.kind === 'legacy') {
    return {
      ...base,
      result: {
        ...pick(result, 'summary', 'strengths', 'weaknesses', 'recommendations'),
        scores: pick(asObject(result).scores, 'accuracy', 'completeness', 'clarity'),
        questions: list(asObject(result).questions).map(item => pick(item, 'question', 'answer')),
      },
    };
  }
  const sections = Object.entries({
    items: ['kind', 'text'],
    questionCoverage: ['question', 'status', 'summary'],
    observedGaps: ['topic', 'gap'],
    practiceTopics: ['topic', 'priority', 'recommendation'],
  }).filter(([key]) => Array.isArray(asObject(result)[key]));
  return {
    ...base,
    result: Object.fromEntries(sections.map(([key, fields]) => [key, list(asObject(result)[key]).map(item => ({
      ...pick(item, ...fields),
      evidence: list(asObject(item).evidence).map(ref => pick(ref, 'eventId', 'quote', 'turnId', 'offsetMs', 'segmentOffset')),
    }))])),
  };
}

function meetingData(ownerId: string, id?: string): ExportData {
  const params = id ? [ownerId, id] : [ownerId];
  const owner = `m.user_id = $1${id ? ' and m.id = $2' : ''}`;
  return {
    meetings: collection(
      `select m.id, m.title, m.state, m.started_at as "startedAt", m.ended_at as "endedAt",
       m.close_reason as "closeReason", m.last_event_at as "lastEventAt",
       m.media_erased_at as "mediaErasedAt",
       case when m.session_snapshot is null then null else
         m.session_snapshot #>> '{models,speech,provider}' = 'fake' or
         m.session_snapshot #>> '{models,text,primary,provider}' = 'fake' end as "testOnly",
       m.goal_snapshot as "goal",
       m.session_snapshot->'context' as "contextSnapshot",
       case when m.session_snapshot is null then null else jsonb_build_object(
         'speech', m.session_snapshot #>> '{models,speech,key}',
         'text', m.session_snapshot #>> '{models,text,primary,key}',
         'vision', m.session_snapshot #>> '{models,vision,primary,key}'
       ) end as "modelKeys"
       from meetings m where ${owner} order by m.id`,
      params, row => ({
        ...row,
        goal: row.goal === null ? null : pick(row.goal, 'id', 'title', 'role', 'stage', 'contextId'),
        contextSnapshot: row.contextSnapshot === null ? null : pick(row.contextSnapshot, 'text', 'terms'),
      }),
    ),
    meetingSnapshotDocuments: collection(
      `select m.id as "meetingId", d.value as document from meetings m
       cross join lateral jsonb_array_elements(case when jsonb_typeof(m.session_snapshot->'documents') = 'array'
         then m.session_snapshot->'documents' else '[]'::jsonb end) with ordinality d(value, ordinal)
       where ${owner} order by m.id, d.ordinal`,
      params, row => ({
        meetingId: row.meetingId,
        document: {
          ...pick(row.document, 'id', 'name', 'format', 'state'),
          fragments: list(asObject(row.document).fragments).map(item => pick(item, 'ordinal', 'text')),
        },
      }),
    ),
    events: collection(
      `select e.id, e.meeting_id as "meetingId", extract(epoch from e.at) * 1000 as at, e.type,
       case when e.type = 'answer' then
         (e.payload - 'materials') || jsonb_build_object('materials', coalesce((
           select jsonb_agg(ref.value order by ref.ord)
           from jsonb_array_elements(case when jsonb_typeof(e.payload->'materials') = 'array'
             then e.payload->'materials' else '[]'::jsonb end) with ordinality ref(value, ord)
           join documents d on d.id::text = ref.value->>'documentId' and d.user_id = m.user_id
         ), '[]'::jsonb))
       else e.payload end as payload
       from meeting_events e join meetings m on m.id = e.meeting_id where ${owner}
       order by e.at, e.id`, params, cleanEvent,
    ),
    reviews: collection(
      `select r.* from (
       select m.id as "meetingId", 'legacy' as kind, true as "testOnly", l.state, l.result, 0 as version
         from meeting_reviews l join meetings m on m.id = l.meeting_id where ${owner}
       union all
       select m.id, 'evidence', null, e.state, e.result, e.review_version
         from evidence_review_jobs e join meetings m on m.id = e.meeting_id where ${owner}
       union all
       select m.id, 'summary', null, s.state, to_jsonb(s.result), 1
         from desktop_meeting_summaries s join meetings m on m.id = s.meeting_id where ${owner}
       ) r order by r."meetingId", r.kind`, params, cleanReview,
    ),
    attachments: collection(
      `select f.meeting_id as "meetingId", f.mime, f.size, f.created_at as "createdAt"
       from files f join meetings m on m.id = f.meeting_id where ${owner} order by f.key`, params,
    ),
    meetingPermissions: collection(
      `select p.meeting_id as "meetingId", p.operation, p.policy_version as "policyVersion",
       p.acknowledged_at as "acknowledgedAt", p.goal_id as "goalId"
       from meeting_permissions p join meetings m on m.id = p.meeting_id
       where ${owner} and p.user_id = m.user_id order by p.meeting_id, p.session_epoch`, params,
    ),
  };
}

function practiceData(ownerId: string, id?: string): ExportData {
  const params = id ? [ownerId, id] : [ownerId];
  const owner = `s.user_id = $1${id ? ' and s.id = $2' : ''}`;
  return {
    practiceSessions: collection(
      `select s.id, s.goal_id as "goalId", s.goal_snapshot as "goalSnapshot", s.stage, s.mode, s.state,
       s.question_count as "questionCount", s.model_key as "modelKey", s.test_only as "testOnly",
       s.started_at as "startedAt", s.ended_at as "endedAt"
       from practice_sessions s where ${owner} order by s.id`, params, row => ({
        ...row, goalSnapshot: pick(row.goalSnapshot, 'id', 'title', 'company', 'role', 'jobDescription', 'contextId',
          'language', 'stage', 'focusTopics', 'reviewMeetingId', 'reviewRevision'),
      }),
    ),
    practiceTurns: collection(
      `select t.id, t.session_id as "sessionId", t.ordinal, t.state, t.question, t.topic, t.answer,
       t.feedback, t.score, t.created_at as "createdAt", t.answered_at as "answeredAt"
       from practice_turns t join practice_sessions s on s.id = t.session_id
       where ${owner} order by t.session_id, t.ordinal`, params,
      row => ({
        ...row,
        feedback: row.feedback === null ? null : pick(row.feedback, 'rubric', 'quote', 'grounding', 'improvements',
          'exampleStructure', 'followUp', 'assessedDimensions', 'rubricVersion'),
      }),
    ),
  };
}

export function exportAccountData(db: Db, account: AuthenticatedAccount, now = new Date()): Promise<Attachment> {
  const ownerId = account.user.id;
  const params = [ownerId];
  return buildExport(db, account, 'account', 'ghosttalk-account-v1.json', {
    profile: collection('select id, email, language, created_at as "createdAt" from users where id = $1 order by id', params),
    settings: collection(
      `select speech_model as "speechModel", text_model as "textModel", vision_model as "visionModel",
       dual_answer as "dualAnswer" from user_settings where user_id = $1 order by user_id`, params,
    ),
    contexts: collection(
      `select id, active, text, terms, fields->>'title' as title, updated_at as "updatedAt"
       from contexts where user_id = $1 order by id`, params,
    ),
    documents: {
      sql: `select id, name, format, state, created_at as "createdAt", encode(source, 'base64') as "sourceBase64"
            from documents where user_id = $1 order by id`,
      params, pageSize: 3,
    },
    documentFragments: collection(
      `select f.document_id as "documentId", f.ordinal, f.text
       from document_fragments f join documents d on d.id = f.document_id
       where d.user_id = $1 order by f.document_id, f.ordinal`, params,
    ),
    ...meetingData(ownerId),
    jobGoals: collection(
      `select id, context_id as "contextId", title, company, role, job_description as "jobDescription",
       language, stage, scheduled_at as "scheduledAt", created_at as "createdAt",
       updated_at as "updatedAt", archived_at as "archivedAt"
       from job_goals where user_id = $1 order by id`, params,
    ),
    ...practiceData(ownerId),
    applications: collection(
      `select id, vacancy_id as "vacancyId", status, created_at as "createdAt", updated_at as "updatedAt",
       true as "testOnly" from job_applications where owner_id = $1 order by id`, params,
    ),
    hhSessions: collection(
      `select id, domain, cookie_count as "cookieCount", status, pause_reason as "pauseReason",
       pause_message as "pauseMessage", created_at as "createdAt", updated_at as "updatedAt"
       from hh_sessions where user_id = $1 order by id`, params,
    ),
    hhAutopilotSettings: collection(
      `select autopilot_enabled as "autopilotEnabled", target_role as "targetRole", search_query as "searchQuery",
       desired_salary as "desiredSalary", profile_text as "profileText", excluded_terms as "excludedTerms",
       daily_apply_limit as "dailyApplyLimit", daily_chat_reply_limit as "dailyChatReplyLimit",
       daily_resume_limit as "dailyResumeLimit", updated_at as "updatedAt"
       from hh_autopilot_settings where user_id = $1 order by user_id`, params,
    ),
    hhJobs: collection(
      `select id, job_type as "jobType", status, pause_reason as "pauseReason", pause_message as "pauseMessage",
       error_code as "errorCode", resumes_synced as "resumesSynced", vacancies_applied as "vacanciesApplied",
       chats_replied as "chatsReplied", created_at as "createdAt", started_at as "startedAt", finished_at as "finishedAt"
       from hh_jobs where user_id = $1 order by created_at, id`, params,
    ),
    hhActionsLog: collection(
      `select id, job_id as "jobId", action_kind as "actionKind", status, resume_id as "resumeId",
       vacancy_id as "vacancyId", negotiation_id as "negotiationId", target_title as "targetTitle",
       company_name as "companyName", target_url as "targetUrl", summary, created_at as "createdAt"
       from hh_actions_log where user_id = $1 order by created_at, id`, params,
    ),
    hhDailyCounters: collection(
      `select day_utc::text as "dayUtc", resumes_count as "resumesCount", applies_count as "appliesCount",
       chat_replies_count as "chatRepliesCount", updated_at as "updatedAt"
       from hh_daily_counters where user_id = $1 order by day_utc`, params,
    ),
    billing: collection(
      `select o.id, o.plan_key as "planKey", o.amount_minor as "amountMinor", o.currency, o.status,
       o.created_at as "createdAt", o.paid_at as "paidAt",
       coalesce((select sum(r.amount_minor) from billing_refunds r where r.order_id = o.id), 0) as "refundedMinor"
       from billing_orders o where o.user_id = $1 order by o.id`, params,
    ),
    billingRefunds: collection(
      `select r.order_id as "orderId", r.amount_minor as "amountMinor", r.created_at as "createdAt"
       from billing_refunds r join billing_orders o on o.id = r.order_id
       where o.user_id = $1 order by r.created_at, r.provider_refund_id`, params,
    ),
  }, now);
}

export function exportMeetingData(db: Db, account: AuthenticatedAccount, id: string, now = new Date()): Promise<Attachment> {
  if (!isUuid(id)) throw new CoreError('not_found');
  id = id.toLowerCase();
  return buildExport(db, account, 'meeting', `ghosttalk-meeting-${id}-v1.json`,
    meetingData(account.user.id, id), now, { table: 'meetings', id });
}

export function exportPracticeData(db: Db, account: AuthenticatedAccount, id: string, now = new Date()): Promise<Attachment> {
  if (!isUuid(id)) throw new CoreError('not_found');
  id = id.toLowerCase();
  return buildExport(db, account, 'practice', `ghosttalk-practice-${id}-v1.json`,
    practiceData(account.user.id, id), now, { table: 'practice_sessions', id });
}
