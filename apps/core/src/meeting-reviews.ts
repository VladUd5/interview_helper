import type { Db } from './db.js';

const QUIET_AFTER_CLOSE_MS = 5_000; // allow the node's outbox to deliver final events
const MAX_EVENTS = 500;
export type ReviewStatus = 'not_applicable' | 'pending' | 'ready' | 'failed';

type ReviewEvent = { type: 'utterance' | 'request' | 'answer'; turnId: string | null; text: string; outcome: string | null };
export interface MeetingReview {
  source: 'test';
  summary: string;
  questions: { question: string; answer: string | null }[];
  scores: { accuracy: number | null; completeness: number | null; clarity: number | null };
  strengths: string[];
  weaknesses: string[];
  recommendations: string[];
}
export type ReviewProvider = (events: ReviewEvent[], signal: AbortSignal) => Promise<MeetingReview>;

export const fakeReview: ReviewProvider = async (events, signal) => {
  signal.throwIfAborted();
  const answers = new Map(events.filter((e) => e.type === 'answer' && e.outcome === 'done')
    .map((e) => [e.turnId, e.text]));
  const questions = events.filter((e) => e.type === 'request').slice(-20)
    .map((e) => ({ question: e.text, answer: e.turnId ? answers.get(e.turnId) ?? null : null }));
  return {
    source: 'test', summary: `В выборке запросов: ${questions.length}; завершённых ответов: ${questions.filter((q) => q.answer !== null).length}.`,
    questions, scores: { accuracy: null, completeness: null, clarity: null },
    strengths: [], weaknesses: [], recommendations: [],
  };
};

/** Runs outside core HTTP. Claims are tied to a specific closure and published only while it is current. */
export async function reviewNextMeeting(db: Db, provider: ReviewProvider, signal: AbortSignal, now = new Date()): Promise<boolean> {
  signal.throwIfAborted();
  // Serialize only the short claim; the meeting close path never waits for a provider.
  const { rows: [job] } = await db.query<{ meeting_id: string; closed_at: string; lease: string }>(
    `with candidate as (
       select m.id, m.ended_at from meetings m
       left join meeting_reviews r on r.meeting_id = m.id
       where m.state = 'closed' and greatest(m.ended_at, m.last_event_at) <= $1
         and (r.meeting_id is null or r.closed_at <> m.ended_at or (r.state = 'pending' and r.lease_until <= clock_timestamp()))
       order by m.ended_at, m.id limit 1 for update of m skip locked
     )
     insert into meeting_reviews (meeting_id, closed_at, state, lease_until)
     select id, ended_at, 'pending', clock_timestamp() + interval '30 seconds' from candidate
     on conflict (meeting_id) do update
     set closed_at = excluded.closed_at, state = 'pending', result = null, lease_until = excluded.lease_until
     where meeting_reviews.closed_at <> excluded.closed_at
        or (meeting_reviews.closed_at = excluded.closed_at and meeting_reviews.state = 'pending'
          and meeting_reviews.lease_until <= clock_timestamp())
     returning meeting_id, closed_at::text, lease_until::text as lease`,
    [new Date(+now - QUIET_AFTER_CLOSE_MS)],
  );
  if (!job) return false;
  const { rows } = await db.query<ReviewEvent>(
    `select type, left(payload->>'text', 2000) as text, payload->>'turnId' as "turnId", payload->>'outcome' as outcome
     from (select id, at, type, payload from meeting_events where meeting_id = $1
           and type in ('utterance', 'request', 'answer') order by at desc, id desc limit $2) e
     order by at, id`, [job.meeting_id, MAX_EVENTS]);
  let result: MeetingReview | null = null;
  try {
    result = await provider(rows.map((row) => ({ ...row, text: row.text ?? '' })), signal);
  } catch { /* Keep the meeting readable and never log input or provider response. */ }
  signal.throwIfAborted();
  await db.query(
    `update meeting_reviews r set state = $4, result = $5, lease_until = null
     from meetings m where r.meeting_id = $1 and r.closed_at = $2 and r.lease_until = $3
       and m.id = r.meeting_id and m.state = 'closed' and m.ended_at = r.closed_at`,
    [job.meeting_id, job.closed_at, job.lease, result ? 'ready' : 'failed', result],
  );
  return true;
}
