import { createHash, randomUUID } from 'node:crypto';
import { CoreError } from '@ia/shared';
import { assertAccountAccess, inAccountTransaction, readAccessibleAccount } from './account-access.js';
import { commercialPolicy } from './commercial-policy.js';
import type { Db } from './db.js';
import { extractLexicalTokens } from './document-retrieval.js';
import { reserveInTransaction, settleInTransaction } from './entitlements.js';
import { practiceResult, type PracticeFinish, type PracticeLease, type PracticeWorkerIdentity } from './practice-contracts.js';
import {
  MAX_PRACTICE_ATTEMPTS, PRACTICE_LEASE_MS, practiceConfig, readPracticeReviewSource, resolvePracticeModel, snapshotTopic,
  type GoalSnapshot, type PracticeConfig, type PracticeFailure, type StoredPracticeFeedback,
} from './practice.js';

type Queryable = Pick<Db, 'query'>;
const MAX_EVIDENCE = 8;
const MAX_DOCUMENTS = 3;
const MAX_EVIDENCE_FRAGMENT_CHARS = 750;
const GENERATOR_WINDOW_MS = 45_000;
const CLAIM_SCAN_LIMIT = 12;

interface JobRow {
  id: string;
  session_id: string;
  user_id: string;
  session_state: 'active' | 'completed' | 'abandoned';
  session_version: number;
  next_turn: number;
  question_count: number;
  goal_snapshot: GoalSnapshot;
  model_key: string;
  model_provider: string;
  model_name: string;
  test_only: boolean;
  turn_id: string;
  ordinal: number;
  question: string | null;
  answer: string | null;
  kind: 'question' | 'feedback';
  state: 'pending' | 'processing' | 'done' | 'failed' | 'cancelled';
  attempts: number;
  version: number;
  lease_valid: boolean;
  lease_token: string | null;
  reserved_id: string | null;
  evidence_digest: string | null;
}
interface Evidence {
  source: string;
  text: string;
}
const jobSelect = `select j.id,j.state,j.kind,j.attempts,j.version,j.lease_token,j.reserved_id,j.evidence_digest,
  coalesce(j.lease_until>clock_timestamp(),false) as lease_valid,t.id as turn_id,t.ordinal,t.question,t.answer,
  s.id as session_id,s.user_id,s.state as session_state,s.version as session_version,s.next_turn,s.question_count,
  s.goal_snapshot,s.model_key,s.model_provider,s.model_name,s.test_only
  from practice_jobs j join practice_turns t on t.id=j.turn_id join practice_sessions s on s.id=t.session_id`;
async function readJob(client: Queryable, id: string, lock = false) {
  return (await client.query<JobRow>(`${jobSelect} where j.id=$1${lock ? ' for update of s,j,t' : ''}`, [id])).rows[0];
}

function isCurrent(job: JobRow) {
  return job.session_state === 'active' && job.session_version === job.version && job.next_turn === job.ordinal;
}
function isLeased(job: JobRow | undefined, lease: PracticeLease): job is JobRow {
  return job !== undefined && job.state === 'processing' && job.lease_token === lease.token && job.lease_valid && isCurrent(job);
}

async function fetchPracticeEvidence(client: Queryable, job: JobRow): Promise<Evidence[]> {
  const { rows: [consent] } = await client.query<{ enabled: boolean }>(
    'select enabled from user_embedding_settings where user_id=$1', [job.user_id],
  );
  if (!consent?.enabled) return [];
  const goal = job.goal_snapshot;
  const evidence: Evidence[] = [];
  if (goal.reviewMeetingId) {
    const review = await readPracticeReviewSource(client, job.user_id, goal.reviewMeetingId);
    if (review && review.revision === goal.reviewRevision) {
      for (const topic of review.topics.filter(entry => goal.focusTopics.includes(snapshotTopic(entry.topic)))) {
        for (const ref of topic.evidence) {
          if (evidence.length >= MAX_EVIDENCE - MAX_DOCUMENTS) break;
          evidence.push({ source: `meeting-event:${ref.eventId}`, text: ref.quote });
        }
      }
    }
  }
  const { tsQuery } = extractLexicalTokens([goal.role, ...goal.focusTopics, job.question ?? goal.jobDescription.slice(0, 1_000)]
    .filter(Boolean).join(' '));
  if (!tsQuery) return evidence;
  // Only explicitly opted-in, owned ready fragments. Lexical retrieval never calls an embedding provider.
  const { rows } = await client.query<{ id: string; ordinal: number; text: string }>(
    `select d.id,f.ordinal,left(f.text,$4) as text from documents d
       join document_fragments f on f.document_id=d.id
       where d.user_id=$1 and d.state='ready'
       and (to_tsvector('simple',left(f.text,$4)) @@ to_tsquery('simple',$2)
          or to_tsvector('russian',left(f.text,$4)) @@ to_tsquery('russian',$2)
          or to_tsvector('english',left(f.text,$4)) @@ to_tsquery('english',$2))
       order by d.id,f.ordinal limit $3`,
    [job.user_id, tsQuery, MAX_DOCUMENTS, MAX_EVIDENCE_FRAGMENT_CHARS],
  );
  return [...evidence, ...rows.filter(row => row.text.trim()).map(row => ({
    source: `document-fragment:${row.id}:${row.ordinal}`, text: row.text,
  }))];
}

const evidenceDigest = (evidence: Evidence[]) => evidence.length
  ? createHash('sha256').update(JSON.stringify(evidence)).digest('hex') : null;

async function reportFailure(client: Queryable, job: JobRow, failure: PracticeFailure) {
  if (job.reserved_id) await settleInTransaction(client, job.user_id, job.reserved_id, 1);
  await client.query("update practice_jobs set state='failed',lease_token=null,lease_until=null where id=$1", [job.id]);
  await client.query("update practice_turns set state='failed',error=$2 where id=$1", [job.turn_id, failure]);
  await client.query('update practice_sessions set version=version+1 where id=$1', [job.session_id]);
}

interface PracticeClaimInput {
  goal: Pick<GoalSnapshot, 'title' | 'company' | 'role' | 'jobDescription' | 'language' | 'stage' | 'focusTopics'>;
  questionCount: number;
  ordinal: number;
  current: { question: string; answer: string } | null;
  prior: { question: string; answer: string }[];
  evidence: string[];
}
export interface ClaimedPracticeJob {
  jobId: string;
  token: string;
  permitUntil: string;
  kind: JobRow['kind'];
  testOnly: boolean;
  input: PracticeClaimInput;
}
async function claimData(client: Queryable, job: JobRow, evidence: Evidence[]): Promise<PracticeClaimInput> {
  const { title, company, role, jobDescription, language, stage, focusTopics } = job.goal_snapshot;
  const { rows } = await client.query<{ question: string; answer: string }>(
    `select left(question,1000) as question,left(answer,900) as answer from practice_turns
       where session_id=$1 and ordinal<$2 and state='feedback_ready' order by ordinal desc limit 2`,
    [job.session_id, job.ordinal],
  );
  return {
    goal: { title, company, role, jobDescription, language, stage, focusTopics },
    questionCount: job.question_count, ordinal: job.ordinal,
    current: job.question && job.answer ? { question: job.question, answer: job.answer } : null,
    prior: rows.reverse(), evidence: evidence.map(item => item.text),
  };
}

export async function claimPracticeJob(db: Db, identity: PracticeWorkerIdentity,
  config: PracticeConfig = practiceConfig()): Promise<{ job: ClaimedPracticeJob | null }> {
  const model = await resolvePracticeModel(db, config);
  if (!model || model.key !== identity.modelKey || model.provider !== identity.provider || model.name !== identity.modelName) {
    return { job: null };
  }
  await db.query(`insert into practice_worker_heartbeats(worker_id,model_key,provider,model_name,last_poll_at)
    values($1,$2,$3,$4,clock_timestamp()) on conflict(worker_id) do update set
    model_key=excluded.model_key,provider=excluded.provider,model_name=excluded.model_name,last_poll_at=excluded.last_poll_at`,
  [identity.workerId, model.key, model.provider, model.name]);

  const { rows: candidates } = await db.query<{ id: string; user_id: string }>(
    `select j.id,s.user_id from practice_jobs j join practice_turns t on t.id=j.turn_id
       join practice_sessions s on s.id=t.session_id where s.state='active' and s.version=j.version and s.next_turn=t.ordinal and s.model_key=$1
       and s.model_provider=$2 and s.model_name=$3 and s.test_only=$4
       and ((j.state='pending' and j.available_at<=clock_timestamp()) or
         (j.state='processing' and j.lease_until<=clock_timestamp()))
       order by j.available_at,j.id limit $5`,
    [model.key, model.provider, model.name, model.testOnly, CLAIM_SCAN_LIMIT],
  );

  for (const candidate of candidates) {
    const claimed = await inAccountTransaction(db, async client => {
      const eligible = await readAccessibleAccount(db, candidate.user_id, { client, lock: true, requireConsent: true });
      const job = await readJob(client, candidate.id, true);
      if (!job || !isCurrent(job) || (job.state !== 'pending' && (job.state !== 'processing' || job.lease_valid))) return;
      if (!eligible || job.attempts >= MAX_PRACTICE_ATTEMPTS) {
        await reportFailure(client, job, eligible ? 'provider_unavailable' : 'access_denied');
        return;
      }
      // A previous process holding an expired lease may have reached the provider.
      if (job.reserved_id) await settleInTransaction(client, job.user_id, job.reserved_id, 1);
      const token = randomUUID();
      const now = new Date();
      let reservedId: string | null = null;
      let permitUntil = now.getTime() + PRACTICE_LEASE_MS;
      try {
        const ticket = await reserveInTransaction(db, client, {
          userId: job.user_id, kind: job.kind === 'feedback' ? 'practice_turns' : 'text_requests',
          operationKey: `practice:${job.id}:${job.attempts + 1}`, modelKey: model.key, provider: model.provider,
        }, now);
        if (ticket) {
          reservedId = ticket.id;
          permitUntil = Math.min(permitUntil, Date.parse(ticket.expiresAt));
        }
      } catch (error) {
        if (!(error instanceof CoreError && error.code === 'access_denied')) throw error;
        await reportFailure(client, job, 'quota_exhausted');
        return;
      }
      if (permitUntil < now.getTime() + GENERATOR_WINDOW_MS) {
        if (reservedId) {
          await settleInTransaction(client, job.user_id, reservedId, 0);
          await client.query('update practice_jobs set attempts=attempts+1 where id=$1', [job.id]);
        }
        await reportFailure(client, job, 'quota_exhausted');
        return;
      }
      const evidence = await fetchPracticeEvidence(client, job);
      const input = await claimData(client, job, evidence);
      await client.query(
        `update practice_jobs set state='processing',attempts=attempts+1,lease_token=$2,lease_until=$3,reserved_id=$4,
            evidence_digest=$5 where id=$1`,
        [job.id, token, new Date(permitUntil), reservedId, evidenceDigest(evidence)],
      );
      return { jobId: job.id, token, permitUntil: new Date(permitUntil).toISOString(), kind: job.kind,
        testOnly: job.test_only, input };
    });
    if (claimed) return { job: claimed };
  }
  return { job: null };
}

async function canContinue(db: Db, client: Queryable, job: JobRow) {
  if (!await readAccessibleAccount(db, job.user_id, { client, requireConsent: true })) return false;
  if (commercialPolicy(db).mode !== 'commercial') return true;
  if (!job.reserved_id) return false;
  return Boolean((await client.query(
    `select 1 from usage_reservations r join access_grants g on g.id=r.grant_id and g.user_id=r.user_id
       where r.id=$1 and r.user_id=$2 and r.state='reserved' and r.expires_at>clock_timestamp()
       and g.revoked_at is null and g.starts_at<=clock_timestamp() and g.ends_at>clock_timestamp()`,
    [job.reserved_id, job.user_id],
  )).rowCount);
}

export async function authorizePracticeLease(db: Db, lease: PracticeLease, config = practiceConfig()) {
  const model = await resolvePracticeModel(db, config);
  if (!model) return { accepted: false };
  const job = await readJob(db, lease.jobId);
  return { accepted: isLeased(job, lease) && model.key === job.model_key && model.name === job.model_name
    && model.provider === job.model_provider && model.testOnly === job.test_only && await canContinue(db, db, job)
    && (!job.evidence_digest || evidenceDigest(await fetchPracticeEvidence(db, job)) === job.evidence_digest) };
}

export async function finishPracticeJob(db: Db, finish: PracticeFinish, config = practiceConfig()) {
  return inAccountTransaction(db, async client => {
    const model = await resolvePracticeModel(client, config);
    if (!model) return { accepted: false };
    const initial = await readJob(client, finish.jobId);
    if (!isLeased(initial, finish)) return { accepted: false };
    await client.query('select 1 from users where id=$1 for update', [initial.user_id]);
    const job = await readJob(client, finish.jobId, true);
    if (!isLeased(job, finish) || model.key !== job.model_key || model.name !== job.model_name
      || model.provider !== job.model_provider || model.testOnly !== job.test_only) return { accepted: false };
    if (!await canContinue(db, client, job)) {
      await reportFailure(client, job, 'access_denied');
      return { accepted: false };
    }
    if (finish.outcome === 'failed') {
      await reportFailure(client, job, finish.error);
      return { accepted: true };
    }
    const parsed = practiceResult.safeParse(finish.output);
    const shouldHaveQuestion = job.kind === 'question' || job.ordinal < job.question_count;
    if (!parsed.success || Boolean(parsed.data.nextQuestion) !== shouldHaveQuestion
      || Boolean(parsed.data.feedback) !== (job.kind === 'feedback')) {
      await reportFailure(client, job, 'invalid_feedback');
      return { accepted: true };
    }
    const { feedback, nextQuestion } = parsed.data;
    const evidence = job.evidence_digest ? await fetchPracticeEvidence(client, job) : [];
    if (evidenceDigest(evidence) !== job.evidence_digest) {
      await reportFailure(client, job, 'access_denied');
      return { accepted: false };
    }
    if (nextQuestion && job.kind === 'feedback') {
      const { rows: previous } = await client.query<{ question: string }>(
        'select question from practice_turns where session_id=$1 and question is not null', [job.session_id],
      );
      const comparable = (question: string) => question.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
      if (previous.some(turn => comparable(turn.question) === comparable(nextQuestion.question))) {
        await reportFailure(client, job, 'invalid_feedback');
        return { accepted: true };
      }
    }
    if (!(await client.query('select 1 from practice_jobs where id=$1 and lease_until>clock_timestamp()', [job.id])).rowCount) {
      return { accepted: false };
    }
    if (feedback) {
      const grounding = feedback.grounding ? evidence[feedback.grounding.index] : null;
      if (!job.answer?.includes(feedback.quote)
        || (feedback.grounding && !grounding?.text.includes(feedback.grounding.quote))
        || ((feedback.rubric.accuracy.score !== null) !== Boolean(grounding))) {
        await reportFailure(client, job, 'invalid_feedback');
        return { accepted: true };
      }
      const scores = Object.values(feedback.rubric).flatMap(entry => entry.score === null ? [] : [entry.score]);
      const score = scores.length ? Math.round((scores.reduce((sum, value) => sum + value, 0) * 20) / scores.length) : null;
      const stored: StoredPracticeFeedback = {
        ...feedback, grounding: grounding?.source ?? null, assessedDimensions: scores.length, rubricVersion: 1,
      };
      await client.query("update practice_turns set feedback=$2,score=$3,state='feedback_ready' where id=$1",
        [job.turn_id, JSON.stringify(stored), score]);
    }
    if (nextQuestion && job.kind === 'question') {
      await client.query("update practice_turns set question=$2,topic=$3,state='question_ready' where id=$1",
        [job.turn_id, nextQuestion.question, nextQuestion.topic]);
    } else if (nextQuestion) {
      await client.query(`insert into practice_turns(id,session_id,ordinal,question,topic,state)
        values($1,$2,$3,$4,$5,'question_ready')`,
      [randomUUID(), job.session_id, job.ordinal + 1, nextQuestion.question, nextQuestion.topic]);
      await client.query('update practice_sessions set next_turn=$2 where id=$1', [job.session_id, job.ordinal + 1]);
    } else {
      await client.query("update practice_sessions set state='completed',ended_at=clock_timestamp() where id=$1", [job.session_id]);
    }
    if (job.reserved_id) await settleInTransaction(client, job.user_id, job.reserved_id, 1);
    await client.query("update practice_jobs set state='done',lease_token=null,lease_until=null where id=$1", [job.id]);
    await client.query('update practice_sessions set version=version+1 where id=$1', [job.session_id]);
    return { accepted: true };
  });
}
