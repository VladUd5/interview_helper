import { createHash, randomUUID } from 'node:crypto';
import { CoreError } from '@ia/shared';
import { z } from 'zod';
import { assertAccountAccess, inAccountTransaction } from './account-access.js';
import type { Db } from './db.js';
import { requireEntitlement } from './entitlements.js';
import { getLanguage } from './settings.js';
import {
  practiceStages, practiceUuid, requiredPracticeText,
  type CreateGoal, type PracticeAnswer, type PracticeStage, type PracticeStart, type UpdateGoal,
} from './practice-contracts.js';

type Queryable = Pick<Db, 'query'>;
type PracticeMode = 'active' | 'completed' | 'abandoned';
export type PracticeTurnState = 'pending' | 'question_ready' | 'answered' | 'feedback_ready' | 'failed';
export type PracticeFailure = 'provider_unavailable' | 'invalid_feedback' | 'quota_exhausted' | 'access_denied';

export const PRACTICE_LEASE_MS = 60_000;
export const PRACTICE_QUEUE_TIMEOUT_MS = 120_000;
export const MAX_PRACTICE_ATTEMPTS = 5;
export const PRACTICE_HISTORY_LIMIT = 50;
const PRACTICE_WORKER_FRESH_MS = 90_000;
const PROGRESS_SESSION_WINDOW = 100;
const WEAK_SCORE_THRESHOLD = 60;

export interface PracticeConfig {
  enabled: boolean;
  modelKey?: string;
  allowTestModel?: boolean;
}

export function practiceConfig(env = process.env): PracticeConfig {
  return {
    enabled: env.PRACTICE_ENABLED === 'true',
    modelKey: env.PRACTICE_MODEL_KEY,
    allowTestModel: env.NODE_ENV === 'test',
  };
}

export interface PracticeModel {
  key: string;
  provider: string;
  name: string;
  testOnly: boolean;
}

export async function resolvePracticeModel(client: Queryable, config: PracticeConfig): Promise<PracticeModel | null> {
  if (!config.enabled || !config.modelKey || !/^[A-Za-z0-9_.:-]{1,128}$/.test(config.modelKey)) return null;
  const { rows: [row] } = await client.query<{ key: string; provider: string; name: string }>(
    "select key, provider, model as name from catalog_models where key=$1 and kind='text' and enabled",
    [config.modelKey],
  );
  if (!row) return null;
  const testOnly = /^(fake|mock|test)(?:[-_.:/]|$)/i.test(row.provider)
    || /^(fake|mock|test)(?:[-_.:/]|$)/i.test(row.key)
    || /^(fake|mock|test)(?:[-_.:/]|$)/i.test(row.name);
  return testOnly && !config.allowTestModel ? null : { ...row, testOnly };
}

function unavailable(): never {
  throw new CoreError('unavailable', 'Тренировки сейчас недоступны. Попробуйте позже.');
}
function conflict(message: string): never {
  throw new CoreError('not_resumable', message);
}
function notFound(): never {
  throw new CoreError('not_found');
}

interface JobGoalFields {
  id: string;
  title: string;
  company: string;
  role: string;
  jobDescription: string;
  contextId: string | null;
  language: 'ru' | 'en';
  stage: PracticeStage;
}
type Goal = JobGoalFields & {
  scheduledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  archivedAt: Date | null;
};
export type MeetingGoal = Pick<JobGoalFields, 'id' | 'title' | 'role' | 'stage' | 'contextId'>;
export type GoalSnapshot = JobGoalFields & {
  focusTopics: string[];
  reviewMeetingId: string | null;
  reviewRevision: string | null;
};

const goalColumns = `id,title,company,role,job_description as "jobDescription", context_id as "contextId",
  language,stage,scheduled_at as "scheduledAt",created_at as "createdAt",updated_at as "updatedAt",archived_at as "archivedAt"`;

const cursorSchema = z.strictObject({ id: practiceUuid, at: z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/) });
function readCursor(cursor?: string) {
  if (!cursor) return null;
  try {
    const parsed = cursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    const date = new Date(parsed.at);
    if (!Number.isFinite(+date) || date.getUTCFullYear() < 1
      || date.toISOString().slice(0, 23) !== parsed.at.slice(0, 23)) throw new Error();
    return parsed;
  } catch {
    throw new CoreError('invalid', 'Некорректный курсор');
  }
}
function paginate<Row extends { id: string; cursorAt: string }>(rows: Row[], limit: number) {
  const entries = rows.slice(0, limit);
  const last = entries.at(-1);
  return {
    entries: entries.map(({ cursorAt: _, ...row }) => row),
    nextCursor: rows.length > limit && last
      ? Buffer.from(JSON.stringify({ id: last.id, at: last.cursorAt })).toString('base64url') : null,
  };
}

export async function listGoals(db: Db, userId: string, opts: { cursor?: string; limit?: number } = {}) {
  const cursor = readCursor(opts.cursor);
  const limit = opts.limit ?? 20;
  const { rows } = await db.query<Goal & { cursorAt: string }>(
    `select ${goalColumns},to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "cursorAt"
      from job_goals where user_id=$1 and ($2::timestamptz is null or (created_at,id) < ($2,$3::uuid))
      order by created_at desc,id desc limit $4`,
    [userId, cursor?.at ?? null, cursor?.id ?? null, limit + 1],
  );
  const { entries, nextCursor } = paginate(rows, limit);
  return { goals: entries, nextCursor };
}
export async function readGoal(db: Queryable, userId: string, id: string): Promise<Goal> {
  const { rows: [row] } = await db.query<Goal>(`select ${goalColumns} from job_goals where user_id=$1 and id=$2`,
    [userId, id]);
  return row ?? notFound();
}
export async function readMeetingGoal(db: Db, userId: string, id: string, client: Queryable = db): Promise<MeetingGoal> {
  const { rows: [row] } = await client.query<MeetingGoal>(
    'select id,title,role,stage,context_id as "contextId" from job_goals where user_id=$1 and id=$2 and archived_at is null',
    [userId, id],
  );
  return row ?? notFound();
}
async function verifyContext(client: Queryable, userId: string, id: string | null | undefined) {
  if (id && !(await client.query('select 1 from contexts where user_id=$1 and id=$2 for key share', [userId, id])).rowCount) {
    notFound();
  }
}
export async function createGoal(db: Db, userId: string, input: CreateGoal): Promise<Goal> {
  const language = input.language ?? await getLanguage(db, userId);
  return inAccountTransaction(db, async client => {
    await assertAccountAccess(db, userId, { client, lock: true });
    await verifyContext(client, userId, input.contextId);
    const { rows: [goal] } = await client.query<Goal>(
      `insert into job_goals(id,user_id,context_id,title,company,role,job_description,language,stage,scheduled_at)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning ${goalColumns}`,
      [randomUUID(), userId, input.contextId ?? null, input.title, input.company ?? '', input.role ?? '',
        input.jobDescription ?? '', language === 'en' ? 'en' : 'ru', input.stage, input.scheduledAt ?? null],
    );
    return goal!;
  });
}
export async function updateGoal(db: Db, userId: string, id: string, input: UpdateGoal): Promise<Goal> {
  return inAccountTransaction(db, async client => {
    await assertAccountAccess(db, userId, { client, lock: true });
    const current = await readGoal(client, userId, id);
    if (current.archivedAt) conflict('Цель находится в архиве');
    await verifyContext(client, userId, input.contextId);
    const { rows: [goal] } = await client.query<Goal>(
      `update job_goals set context_id=$3,title=$4,company=$5,role=$6,job_description=$7,language=$8,stage=$9,
       scheduled_at=$10,updated_at=clock_timestamp() where user_id=$1 and id=$2 returning ${goalColumns}`,
      [userId, id, input.contextId === undefined ? current.contextId : input.contextId,
        input.title ?? current.title, input.company ?? current.company, input.role ?? current.role,
        input.jobDescription ?? current.jobDescription, input.language ?? current.language, input.stage ?? current.stage,
        input.scheduledAt === undefined ? current.scheduledAt : input.scheduledAt],
    );
    return goal!;
  });
}
export async function archiveGoal(db: Db, userId: string, id: string): Promise<Goal> {
  return inAccountTransaction(db, async client => {
    await assertAccountAccess(db, userId, { client, lock: true });
    const { rows: [goal] } = await client.query<Goal>(
      `update job_goals set archived_at=coalesce(archived_at,clock_timestamp()),
        updated_at=case when archived_at is null then clock_timestamp() else updated_at end
       where user_id=$1 and id=$2 returning ${goalColumns}`,
      [userId, id],
    );
    return goal ?? notFound();
  });
}

export interface PracticeSessionRow {
  id: string;
  userId: string;
  goalId: string;
  goalSnapshot: GoalSnapshot;
  stage: PracticeStage;
  mode: 'text';
  modelKey: string;
  modelProvider: string;
  modelName: string;
  testOnly: boolean;
  state: PracticeMode;
  questionCount: number;
  version: number;
  nextTurn: number;
  startedAt: Date;
  endedAt: Date | null;
  requestDigest: string;
}
const internalSessionColumns = `id,user_id as "userId",goal_id as "goalId",goal_snapshot as "goalSnapshot",stage,mode,
  model_key as "modelKey",model_provider as "modelProvider",model_name as "modelName",test_only as "testOnly",
  state,question_count as "questionCount",version,next_turn as "nextTurn",started_at as "startedAt",ended_at as "endedAt",
  request_digest as "requestDigest"`;
const publicSession = ({ userId: _, modelProvider: _p, modelName: _m, requestDigest: _r, ...dto }: PracticeSessionRow) => dto;
export async function practiceSessionRow(client: Queryable, userId: string, id: string, lock = false) {
  const { rows: [session] } = await client.query<PracticeSessionRow>(
    `select ${internalSessionColumns} from practice_sessions where user_id=$1 and id=$2${lock ? ' for update' : ''}`,
    [userId, id],
  );
  return session ?? notFound();
}

interface TurnRow {
  id: string;
  ordinal: number;
  question: string | null;
  topic: string | null;
  answer: string | null;
  feedback: StoredPracticeFeedback | null;
  score: number | null;
  answeredAt: Date | null;
  state: PracticeTurnState;
  error: PracticeFailure | null;
}
export type StoredPracticeFeedback = Omit<z.output<typeof import('./practice-contracts.js').practiceFeedback>, 'grounding'> & {
  grounding: string | null;
  assessedDimensions: number;
  rubricVersion: 1;
};

async function sessionWithTurns(client: Queryable, session: PracticeSessionRow) {
  const { rows } = await client.query<TurnRow>(
    `select t.id,t.ordinal,t.question,t.topic,t.answer,t.feedback,t.score,t.answered_at as "answeredAt",
       case when t.state in ('pending','answered') and
         ((j.state='pending' and j.available_at <= clock_timestamp() - $2 * interval '1 ms') or
          (j.state='processing' and j.lease_until <= clock_timestamp()))
          then 'failed' else t.state end as state,
       case when t.state in ('pending','answered') and
         ((j.state='pending' and j.available_at <= clock_timestamp() - $2 * interval '1 ms') or
          (j.state='processing' and j.lease_until <= clock_timestamp()))
          then 'provider_unavailable' else t.error end as error
       from practice_turns t
       left join practice_jobs j on j.turn_id=t.id and j.kind = case when t.answer is null then 'question' else 'feedback' end
       where t.session_id=$1 order by t.ordinal`,
    [session.id, PRACTICE_QUEUE_TIMEOUT_MS],
  );
  return { ...publicSession(session), turns: rows };
}
export async function readPracticeSession(db: Db, userId: string, id: string) {
  return inAccountTransaction(db, async client => {
    const session = await practiceSessionRow(client, userId, id, true);
    return sessionWithTurns(client, session);
  });
}
export async function listPracticeSessions(db: Db, userId: string, opts: { goalId?: string; cursor?: string; limit?: number } = {}) {
  if (opts.goalId) await readGoal(db, userId, opts.goalId);
  const cursor = readCursor(opts.cursor);
  const limit = opts.limit ?? 20;
  const { rows } = await db.query<PracticeSessionRow & { cursorAt: string }>(
    `select ${internalSessionColumns},to_char(started_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "cursorAt"
       from practice_sessions where user_id=$1 and ($2::uuid is null or goal_id=$2)
       and ($3::timestamptz is null or (started_at,id)<($3,$4::uuid))
       order by started_at desc,id desc limit $5`,
    [userId, opts.goalId ?? null, cursor?.at ?? null, cursor?.id ?? null, limit + 1],
  );
  const { entries, nextCursor } = paginate(rows, limit);
  return { sessions: entries.map(publicSession), nextCursor };
}

const reviewReference = z.object({ eventId: practiceUuid, quote: requiredPracticeText(500) });
const reviewTopic = z.object({
  topic: requiredPracticeText(200),
  priority: z.enum(['high', 'medium', 'low']),
  evidence: z.array(reviewReference).min(1).max(4),
});
const reviewResult = z.object({ practiceTopics: z.array(reviewTopic).max(20) });
export async function readPracticeReviewSource(client: Queryable, userId: string, meetingId: string) {
  const { rows: [row] } = await client.query<{ result: unknown; revision: string }>(
    `select j.result,j.input_revision::text as revision
       from evidence_review_jobs j join meetings m on m.id=j.meeting_id
       where m.user_id=$1 and m.id=$2 and m.state='closed' and j.state in ('ready','partial')
         and j.review_version=2 and j.input_revision=m.evidence_revision and j.result is not null`,
    [userId, meetingId],
  );
  if (!row) return null;
  const result = reviewResult.safeParse(row.result);
  if (!result.success) return null;
  const references = result.data.practiceTopics.flatMap(topic => topic.evidence);
  const { rows } = await client.query<{ id: string; text: string | null }>(
    `select id,payload->>'text' as text from meeting_events where meeting_id=$1 and id=any($2::uuid[])
       and type in ('utterance','request','answer')`,
    [meetingId, [...new Set(references.map(ref => ref.eventId))]],
  );
  const evidenceById = new Map(rows.map(event => [event.id, event.text]));
  const topics = result.data.practiceTopics.map(topic => ({
    ...topic,
    evidence: topic.evidence.filter(ref => evidenceById.get(ref.eventId)?.includes(ref.quote)),
  })).filter(topic => topic.evidence.length > 0);
  return { revision: row.revision, topics };
}
export function snapshotTopic(text: string) {
  return Array.from(text.replace(/\p{Cc}/gu, ' ').replace(/\s+/gu, ' ').trim()).slice(0, 120).join('');
}

async function makeGoalSnapshot(client: Queryable, userId: string, input: PracticeStart): Promise<GoalSnapshot> {
  const goal = await readGoal(client, userId, input.goalId);
  if (goal.archivedAt) notFound();
  const { id, title, company, role, jobDescription, contextId, language } = goal;
  let focusTopics = input.focusTopic ? [snapshotTopic(input.focusTopic)] : [];
  let reviewRevision: string | null = null;
  if (input.reviewMeetingId) {
    const review = await readPracticeReviewSource(client, userId, input.reviewMeetingId);
    if (!review) return notFound();
    reviewRevision = review.revision;
    const priorities = { high: 0, medium: 1, low: 2 };
    const available = [...new Set(review.topics.sort((a, b) => priorities[a.priority] - priorities[b.priority])
      .map(entry => snapshotTopic(entry.topic)).filter(Boolean))];
    focusTopics = focusTopics.length ? available.filter(topic => topic === focusTopics[0]) : available.slice(0, 3);
    if (!focusTopics.length) throw new CoreError('invalid', 'В разборе нет выбранной темы с подтверждённой цитатой');
  }
  return { id, title, company, role, jobDescription, contextId, language, stage: input.stage,
    focusTopics, reviewMeetingId: input.reviewMeetingId ?? null, reviewRevision };
}

async function ensurePracticeReady(client: Queryable, config: PracticeConfig) {
  const model = await resolvePracticeModel(client, config);
  if (!model) return unavailable();
  const { rowCount } = await client.query(
    `select 1 from practice_worker_heartbeats where model_key=$1 and provider=$2 and model_name=$3
       and last_poll_at > clock_timestamp() - $4 * interval '1 ms' limit 1`,
    [model.key, model.provider, model.name, PRACTICE_WORKER_FRESH_MS],
  );
  if (!rowCount) return unavailable();
  return model;
}

const startDigest = ({ goalId, stage, questionCount, reviewMeetingId, focusTopic }: PracticeStart) =>
  createHash('sha256').update(JSON.stringify([goalId, stage, questionCount, reviewMeetingId, focusTopic])).digest('hex');

export async function insertPracticeJob(client: Queryable, turnId: string, kind: 'question' | 'feedback', version: number) {
  await client.query('insert into practice_jobs(id,turn_id,kind,version) values($1,$2,$3,$4)',
    [randomUUID(), turnId, kind, version]);
}
export async function startPracticeSession(db: Db, userId: string, input: PracticeStart, config = practiceConfig()) {
  return inAccountTransaction(db, async client => {
    await assertAccountAccess(db, userId, { client, lock: true, requireConsent: true });
    const digest = startDigest(input);
    const { rows: [previous] } = await client.query<PracticeSessionRow>(
      `select ${internalSessionColumns} from practice_sessions where user_id=$1 and request_id=$2`,
      [userId, input.requestId],
    );
    if (previous) {
      if (previous.requestDigest !== digest) conflict('Этот идентификатор уже использован');
      return sessionWithTurns(client, previous);
    }
    const snapshot = await makeGoalSnapshot(client, userId, input);
    if ((await client.query("select 1 from practice_sessions where user_id=$1 and state='active'", [userId])).rowCount) {
      conflict('Завершите текущую тренировку перед новой');
    }
    const model = await ensurePracticeReady(client, config);
    await requireEntitlement(db, client, userId, { modelKeys: [model.key], kind: 'practice_turns' });
    await requireEntitlement(db, client, userId, { modelKeys: [model.key], kind: 'text_requests' });
    const { rows: [session] } = await client.query<PracticeSessionRow>(
      `insert into practice_sessions(id,user_id,goal_id,goal_snapshot,stage,question_count,request_id,request_digest,
          model_key,model_provider,model_name,test_only) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
          returning ${internalSessionColumns}`,
      [randomUUID(), userId, input.goalId, JSON.stringify(snapshot), input.stage, input.questionCount, input.requestId, digest,
        model.key, model.provider, model.name, model.testOnly],
    );
    const turnId = randomUUID();
    await client.query("insert into practice_turns(id,session_id,ordinal,state) values($1,$2,1,'pending')",
      [turnId, session!.id]);
    await insertPracticeJob(client, turnId, 'question', 1);
    return sessionWithTurns(client, session!);
  });
}

export async function answerPractice(db: Db, userId: string, id: string, input: PracticeAnswer, config = practiceConfig()) {
  return inAccountTransaction(db, async client => {
    await assertAccountAccess(db, userId, { client, lock: true, requireConsent: true });
    const session = await practiceSessionRow(client, userId, id, true);
    const { rows: [prior] } = await client.query<{ id: string; answer: string }>(
      'select id,answer from practice_turns where session_id=$1 and operation_key=$2',
      [id, input.requestId],
    );
    if (prior) {
      if (prior.id !== input.turnId || prior.answer !== input.answer) conflict('Этот идентификатор уже использован');
      return sessionWithTurns(client, session);
    }
    const { rows: [turn] } = await client.query<{ ordinal: number; state: PracticeTurnState }>(
      'select ordinal,state from practice_turns where session_id=$1 and id=$2', [id, input.turnId],
    );
    if (!turn) notFound();
    if (session.state !== 'active' || session.version !== input.version
      || turn!.state !== 'question_ready' || turn!.ordinal !== session.nextTurn) conflict('Вопрос изменился. Обновите тренировку.');
    await ensureSessionModel(client, session, config);
    await requireEntitlement(db, client, userId, { modelKeys: [session.modelKey], kind: 'practice_turns' });
    await client.query(`update practice_turns set answer=$2,operation_key=$3,
      answered_at=clock_timestamp(),state='answered' where id=$1`, [input.turnId, input.answer, input.requestId]);
    session.version++;
    await client.query('update practice_sessions set version=$2 where id=$1', [id, session.version]);
    await insertPracticeJob(client, input.turnId, 'feedback', session.version);
    return sessionWithTurns(client, session);
  });
}
async function ensureSessionModel(client: Queryable, session: PracticeSessionRow, config: PracticeConfig) {
  const model = await ensurePracticeReady(client, config);
  if (model.key !== session.modelKey || model.provider !== session.modelProvider || model.name !== session.modelName
    || model.testOnly !== session.testOnly) unavailable();
}

export async function endPracticeSession(db: Db, userId: string, id: string) {
  return inAccountTransaction(db, async client => {
    await assertAccountAccess(db, userId, { client, lock: true });
    const session = await practiceSessionRow(client, userId, id, true);
    if (session.state === 'active') {
      const { rows: [ended] } = await client.query<PracticeSessionRow>(
        `update practice_sessions set state='abandoned',ended_at=clock_timestamp(),version=version+1 where id=$1
          returning ${internalSessionColumns}`, [id],
      );
      await client.query(
        `update practice_jobs j set state='cancelled',lease_token=null,lease_until=null
           from practice_turns t where t.session_id=$1 and j.turn_id=t.id and j.state in ('pending','processing')`, [id],
      );
      return sessionWithTurns(client, ended!);
    }
    return sessionWithTurns(client, session);
  });
}

export async function retryPractice(db: Db, userId: string, id: string, version: number, config = practiceConfig()) {
  return inAccountTransaction(db, async client => {
    await assertAccountAccess(db, userId, { client, lock: true, requireConsent: true });
    const session = await practiceSessionRow(client, userId, id, true);
    const { rows: [job] } = await client.query<{ id: string; turn_id: string; kind: 'question' | 'feedback'; attempts: number }>(
      `select j.id,j.turn_id,j.kind,j.attempts from practice_jobs j join practice_turns t on t.id=j.turn_id
         where t.session_id=$1 and t.ordinal=$2 and j.kind = case when t.answer is null then 'question' else 'feedback' end
           and (j.state='failed'
             or (j.state='pending' and j.available_at <= clock_timestamp() - $3 * interval '1 ms')
             or (j.state='processing' and j.lease_until <= clock_timestamp())) for update of j`,
      [id, session.nextTurn, PRACTICE_QUEUE_TIMEOUT_MS],
    );
    if (session.state !== 'active' || version !== session.version || !job || job.attempts >= MAX_PRACTICE_ATTEMPTS) {
      conflict('Повтор недоступен. Обновите тренировку или начните новую.');
    }
    await ensureSessionModel(client, session, config);
    await requireEntitlement(db, client, userId, { modelKeys: [session.modelKey],
      kind: job!.kind === 'question' ? 'text_requests' : 'practice_turns' });
    session.version++;
    await client.query('update practice_sessions set version=$2 where id=$1', [id, session.version]);
    await client.query(
      `update practice_jobs set state='pending',available_at=clock_timestamp(),lease_token=null,lease_until=null,version=$2,
        reserved_id=null where id=$1`, [job!.id, session.version],
    );
    await client.query('update practice_turns set state=$2,error=null where id=$1',
      [job!.turn_id, job!.kind === 'question' ? 'pending' : 'answered']);
    return sessionWithTurns(client, session);
  });
}

interface ProgressRow {
  stage: PracticeStage;
  endedAt: Date;
  sessionId: string;
  ordinal: number;
  topic: string;
  score: number | null;
  feedback: StoredPracticeFeedback;
  testOnly: boolean;
}
const average = (scores: number[]) => scores.length
  ? Math.round(scores.reduce((sum, score) => sum + score, 0) / scores.length) : null;

function stageProgress(rows: ProgressRow[], stage: PracticeStage, testOnly: boolean) {
  const assessed = rows.filter(row => row.stage === stage && row.testOnly === testOnly && row.feedback.rubricVersion === 1);
  const sessions = new Map<string, ProgressRow[]>();
  const topics = new Map<string, ProgressRow[]>();
  const dimensions = { relevance: 0, structure: 0, specificity: 0, accuracy: 0 };
  for (const row of assessed) {
    const session = sessions.get(row.sessionId) ?? [];
    session.push(row);
    sessions.set(row.sessionId, session);
    const topicKey = row.topic.toLowerCase().trim();
    const matching = topics.get(topicKey) ?? [];
    matching.push(row);
    topics.set(topicKey, matching);
    for (const dimension of Object.keys(dimensions) as Array<keyof typeof dimensions>) {
      if (row.feedback.rubric[dimension].score !== null) dimensions[dimension]++;
    }
  }
  const scoring = (values: ProgressRow[]) => {
    const scores = values.flatMap(row => row.score === null ? [] : [row.score]);
    return { sampleSize: scores.length, averageScore: average(scores) };
  };
  return {
    stage, rubricVersion: 1, testOnly, ...scoring(assessed), turnCount: assessed.length, assessedDimensions: dimensions,
    trends: [...sessions.values()].map(values => ({
      sessionId: values[0]!.sessionId, date: values[0]!.endedAt, ...scoring(values),
    })).reverse(),
    weakTopics: [...topics.values()].map(values => ({
      topic: values[0]!.topic, lastPracticedAt: values[0]!.endedAt, ...scoring(values),
    })).filter(topic => topic.averageScore !== null && topic.averageScore < WEAK_SCORE_THRESHOLD)
      .sort((a, b) => a.averageScore! - b.averageScore!).slice(0, 10),
  };
}
export async function readPracticeProgress(db: Db, userId: string, goalId?: string) {
  if (goalId) await readGoal(db, userId, goalId);
  const { rows } = await db.query<ProgressRow>(
    `select s.id as "sessionId",s.stage,s.ended_at as "endedAt",s.test_only as "testOnly",
       t.ordinal,t.topic,t.score,t.feedback from (
         select id,stage,ended_at,test_only from practice_sessions where user_id=$1 and ($2::uuid is null or goal_id=$2)
           and state='completed' order by ended_at desc,id desc limit $3
       ) s join practice_turns t on s.id=t.session_id where t.state='feedback_ready'
       order by s.ended_at desc,s.id desc,t.ordinal`,
    [userId, goalId ?? null, PROGRESS_SESSION_WINDOW],
  );
  return {
    goalId: goalId ?? null,
    sessionWindow: PROGRESS_SESSION_WINDOW,
    stages: practiceStages.map(stage => stageProgress(rows, stage, false)),
    testStages: rows.some(row => row.testOnly) ? practiceStages.map(stage => stageProgress(rows, stage, true)) : [],
  };
}
