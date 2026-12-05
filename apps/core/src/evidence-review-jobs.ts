import { randomUUID } from 'node:crypto';
import { CoreError } from '@ia/shared';
import type { PoolClient } from 'pg';
import type { Db } from './db.js';
import { isUuid } from './ids.js';
import { validateReviewItems, type ReviewEvidenceEvent } from './review-evidence.js';

const REVIEW_VERSION = 1;
const MAX_EVENTS = 100;
const MAX_EVENT_CHARS = 1_500;
const MAX_SOURCE_CHARS = 24_000;
const QUIET_SECONDS = 5;
const LEASE_SECONDS = 60;
const MAX_ATTEMPTS = 3;
const RETRY_SECONDS = 5;

type Scope = { userId: string; meetingId: string };
type QueryDb = Pick<Db, 'query'>;
type Coverage = { storedEventsAtLeast: number; includedEvents: number; truncated: boolean; deliveryConfirmed: false };
type Ready = { state: 'ready'; meetingId: string; closureId: string; inputRevision: string; reviewVersion: number;
  coverage: Coverage; items: NonNullable<ReturnType<typeof validateReviewItems>> };
type Status = { state: 'not_applicable' | 'unavailable' | 'missing' | 'pending' | 'outdated' | 'empty' | 'failed' } | Ready;
type OwnerState = { state: 'active' | 'closed'; closed_at: string; revision: string;
  job_state: 'pending' | 'ready' | 'failed' | null; current: boolean; expired: boolean; result: Ready | null };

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
  } finally { client.release(); }
}

async function ownerState(db: QueryDb, a: Scope): Promise<OwnerState> {
  const { rows: [row] } = await db.query<OwnerState>(
    `select m.state, m.ended_at::text as closed_at, m.evidence_revision::text as revision,
       j.state as job_state, j.closed_at = m.ended_at and j.input_revision = m.evidence_revision as current,
       j.attempts >= $3 and j.lease_until <= clock_timestamp() as expired, j.result
     from meetings m left join evidence_review_jobs j on j.meeting_id = m.id
     where m.id = $1 and m.user_id = $2`, [a.meetingId, a.userId, MAX_ATTEMPTS]);
  if (!row) throw new CoreError('not_found');
  return row;
}

function publicState(row: OwnerState, enabled: boolean): Status {
  if (row.state !== 'closed') return { state: 'not_applicable' };
  if (!row.job_state) return { state: enabled ? 'missing' : 'unavailable' };
  if (!row.current) return { state: 'outdated' };
  if (row.result) return row.result;
  if (row.job_state === 'failed' || row.expired) return { state: 'failed' };
  return { state: enabled ? 'pending' : 'unavailable' };
}

async function source(db: QueryDb, meetingId: string) {
  type EventWithMetadata = ReviewEvidenceEvent & { lane: string | null; outcome: string | null };
  const { rows } = await db.query<EventWithMetadata & { shortened: boolean }>(
    `select e.id as "eventId", e.type, left(e.payload->>'text', $2) as text,
       e.payload->>'turnId' as "turnId", e.payload->>'lane' as lane, e.payload->>'outcome' as outcome,
       round(extract(epoch from e.at - m.started_at) * 1000)::float8 as "offsetMs",
       length(e.payload->>'text') > $2 as shortened
     from meeting_events e join meetings m on m.id = e.meeting_id
     where e.meeting_id = $1 and e.type in ('utterance', 'request', 'answer')
     order by e.at desc, e.id desc limit $3`, [meetingId, MAX_EVENT_CHARS, MAX_EVENTS + 1]);
  const events: EventWithMetadata[] = [];
  let chars = 0;
  let shortened = false;
  for (const row of rows.slice(0, MAX_EVENTS)) {
    if (!row.text?.trim()) continue;
    if (chars + row.text.length > MAX_SOURCE_CHARS) break;
    events.push({ eventId: row.eventId, type: row.type, text: row.text,
      lane: row.lane, outcome: row.outcome,
      turnId: row.turnId && isUuid(row.turnId) ? row.turnId : null,
      offsetMs: Number.isSafeInteger(row.offsetMs) && row.offsetMs !== null && row.offsetMs >= 0 ? row.offsetMs : null });
    chars += row.text.length;
    shortened ||= row.shortened;
  }
  const coverage: Coverage = { storedEventsAtLeast: rows.length, includedEvents: events.length,
    truncated: shortened || events.length < rows.length, deliveryConfirmed: false };
  return { events: events.reverse(), coverage };
}

export async function readEvidenceReview(db: Db, a: Scope, enabled: boolean): Promise<Status> {
  return publicState(await ownerState(db, a), enabled);
}

export async function requestEvidenceReview(db: Db, a: Scope, enabled: boolean): Promise<Status> {
  return transaction(db, async (client) => {
    // The second query takes a fresh snapshot after waiting for any concurrent mutation.
    await client.query('select id from meetings where id = $1 and user_id = $2 for update', [a.meetingId, a.userId]);
    const row = await ownerState(client, a);
    const status = publicState(row, enabled);
    if (!enabled || status.state === 'ready' || status.state === 'pending' || status.state === 'not_applicable') return status;
    if (!(await source(client, a.meetingId)).events.length) return { state: 'empty' };
    await client.query(
      `insert into evidence_review_jobs (meeting_id, closed_at, input_revision, state)
       values ($1, $2, $3, 'pending') on conflict (meeting_id) do update
       set closed_at = excluded.closed_at, input_revision = excluded.input_revision, state = 'pending',
           attempts = 0, available_at = clock_timestamp(), lease_token = null, lease_until = null, result = null`,
      [a.meetingId, row.closed_at, row.revision]);
    return { state: 'pending' };
  });
}

export async function claimEvidenceReview(db: Db) {
  return transaction(db, async (client) => {
    const { rows: [job] } = await client.query<{ meetingId: string; closureId: string; inputRevision: string }>(
      `select m.id as "meetingId", j.closed_at::text as "closureId", j.input_revision::text as "inputRevision"
       from evidence_review_jobs j join meetings m on m.id = j.meeting_id
       join users u on u.id = m.user_id join allowed_emails ae on ae.email = u.email
       where m.state = 'closed' and m.ended_at = j.closed_at and m.evidence_revision = j.input_revision
         and j.state = 'pending' and j.available_at <= clock_timestamp() and j.attempts < $1
         and (j.lease_until is null or j.lease_until <= clock_timestamp())
         and greatest(m.ended_at, m.last_event_at) <= clock_timestamp() - $2::int * interval '1 second'
       order by j.available_at, m.id limit 1 for update of m skip locked`, [MAX_ATTEMPTS, QUIET_SECONDS]);
    if (!job) return { job: null };
    const token = randomUUID();
    // Recheck the job in a fresh statement: the meeting may have unlocked during the SELECT.
    const lease = await client.query(
      `update evidence_review_jobs j set attempts = attempts + 1, lease_token = $2,
         lease_until = clock_timestamp() + $3::int * interval '1 second'
       from meetings m where j.meeting_id = $1 and m.id = j.meeting_id and m.state = 'closed'
         and m.ended_at = j.closed_at and m.evidence_revision = j.input_revision and j.input_revision = $5
         and j.state = 'pending' and j.available_at <= clock_timestamp() and j.attempts < $4
         and (j.lease_until is null or j.lease_until <= clock_timestamp())`,
      [job.meetingId, token, LEASE_SECONDS, MAX_ATTEMPTS, job.inputRevision]);
    if (!lease.rowCount) return { job: null };
    return { job: { ...job, token, reviewVersion: REVIEW_VERSION, ...await source(client, job.meetingId) } };
  });
}

type Finish = { meetingId: string; token: string } & (
  { outcome: 'completed'; items: unknown } | { outcome: 'retryable' | 'failed' }
);

export async function finishEvidenceReview(db: Db, a: Finish): Promise<{ accepted: boolean }> {
  return transaction(db, async (client) => {
    await client.query('select id from meetings where id = $1 for update', [a.meetingId]);
    const { rows: [job] } = await client.query<{ closureId: string; inputRevision: string; attempts: number }>(
      `select j.closed_at::text as "closureId", j.input_revision::text as "inputRevision", j.attempts
       from evidence_review_jobs j join meetings m on m.id = j.meeting_id
       join users u on u.id = m.user_id join allowed_emails ae on ae.email = u.email
       where m.id = $1 and m.state = 'closed' and m.ended_at = j.closed_at and m.evidence_revision = j.input_revision
         and j.state = 'pending' and j.lease_token = $2 and j.lease_until > clock_timestamp()`, [a.meetingId, a.token]);
    if (!job) return { accepted: false };
    let result: Ready | null = null;
    if (a.outcome === 'completed') {
      const { events, coverage } = await source(client, a.meetingId);
      const items = validateReviewItems(a.items, events);
      if (items) result = { state: 'ready', meetingId: a.meetingId, closureId: job.closureId,
        inputRevision: job.inputRevision, reviewVersion: REVIEW_VERSION, coverage, items };
    }
    const retry = a.outcome === 'retryable' && job.attempts < MAX_ATTEMPTS;
    const update = await client.query(
      `update evidence_review_jobs set state = $3, result = $4, lease_token = null, lease_until = null,
         available_at = clock_timestamp() + $5::int * interval '1 second'
       where meeting_id = $1 and lease_token = $2 and lease_until > clock_timestamp()`,
      [a.meetingId, a.token, result ? 'ready' : retry ? 'pending' : 'failed', result, RETRY_SECONDS]);
    return { accepted: update.rowCount === 1 };
  });
}
