import { randomUUID } from 'node:crypto';
import { CoreError, type DesktopSummaryClaim, type DesktopSummaryFinish, type DesktopSummaryResult,
  type DesktopSummaryScope, type Snapshot } from '@ia/shared';
import type { Db } from './db.js';
import { readAccessibleAccount } from './account-access.js';
import { commercialPolicy } from './commercial-policy.js';
import { buildSnapshot } from './snapshot.js';

const EVENT_TYPES = ['utterance', 'request', 'answer'];
const SOURCE_EVENTS = 160;
const SOURCE_CHARS = 24_000;
const SUMMARY_LEASE_SECONDS = 45;
type QueryDb = Pick<Db, 'query'>;
type Meeting = { state: 'active' | 'closed'; closed_at: string; snapshot: Snapshot | null };
type Stored = { state: 'pending' | 'ready' | 'failed'; result: string | null; current: boolean; in_progress: boolean };

async function ownedMeeting(db: Db, client: QueryDb, a: DesktopSummaryScope, lock: boolean): Promise<Meeting> {
  const user = await readAccessibleAccount(db, a.userId, {
    client,
    lock,
    requireConsent: commercialPolicy(db).mode === 'commercial',
  });
  if (!user) throw new CoreError('not_found');
  const { rows: [row] } = await client.query<Meeting>(
    `select m.state, m.ended_at::text as closed_at, m.session_snapshot as snapshot
     from meetings m
     where m.id = $1 and m.user_id = $2${lock ? ' for update of m' : ''}`, [a.meetingId, a.userId]);
  if (!row) throw new CoreError('not_found');
  return row;
}

async function summaryVersion(db: QueryDb, meetingId: string): Promise<{ count: string; stored: Stored | null }> {
  const { rows: [row] } = await db.query<{ count: string; stored: Stored | null }>(
    `select v.count, case when s.meeting_id is null then null else jsonb_build_object(
       'state', s.state, 'result', s.result, 'current', s.closed_at = m.ended_at and s.event_count = v.count,
       'in_progress', s.state = 'pending' and s.lease_until > clock_timestamp()) end as stored
     from meetings m cross join lateral (select count(*) from meeting_events e
       where e.meeting_id = m.id and e.type = any($2::text[])) v
     left join desktop_meeting_summaries s on s.meeting_id = m.id where m.id = $1`, [meetingId, EVENT_TYPES]);
  if (!row) throw new CoreError('not_found');
  return row;
}

function publicState(count: string, stored: Stored | null): DesktopSummaryResult {
  if (stored?.in_progress) return { state: 'pending' };
  if (count === '0') return { state: 'empty' };
  if (!stored) return { state: 'missing' };
  if (!stored.current) return { state: 'outdated' };
  if (stored.state === 'ready' && stored.result) return { state: 'ready', text: stored.result };
  return { state: 'failed' };
}

export async function readDesktopSummary(db: Db, a: DesktopSummaryScope): Promise<DesktopSummaryResult> {
  const meeting = await ownedMeeting(db, db, a, false);
  if (meeting.state !== 'closed') return { state: 'not_applicable' };
  const { count, stored } = await summaryVersion(db, a.meetingId);
  return publicState(count, stored);
}

export async function claimDesktopSummary(db: Db, a: DesktopSummaryScope): Promise<DesktopSummaryClaim> {
  const client = await db.connect();
  try {
    await client.query('begin');
    const meeting = await ownedMeeting(db, client, a, true);
    if (meeting.state !== 'closed') { await client.query('commit'); return { summary: { state: 'not_applicable' } }; }
    const { count, stored } = await summaryVersion(client, a.meetingId);
    const summary = publicState(count, stored);
    if (summary.state === 'ready' || summary.state === 'pending' || summary.state === 'empty') {
      await client.query('commit');
      return { summary };
    }
    const { rows } = await client.query<{ type: string; lane: string | null; outcome: string | null; text: string }>(
      `select type, payload->>'lane' as lane, payload->>'outcome' as outcome,
         left(coalesce(payload->>'text', ''), 2000) as text
       from meeting_events where meeting_id = $1 and type = any($2::text[]) order by at desc, id desc limit $3`,
      [a.meetingId, EVENT_TYPES, SOURCE_EVENTS]);
    let remaining = SOURCE_CHARS;
    const source: string[] = [];
    for (const row of rows) {
      if (!row.text.trim()) continue;
      const line = JSON.stringify(row);
      if (line.length + 1 > remaining) break;
      source.push(line);
      remaining -= line.length + 1;
    }
    if (!source.length) { await client.query('commit'); return { summary: { state: 'empty' } }; }
    const snapshot = meeting.snapshot ?? await buildSnapshot(client, a.userId, a.meetingId);
    const token = randomUUID();
    await client.query(`insert into desktop_meeting_summaries (meeting_id, closed_at, event_count, state, lease_token, lease_until)
       values ($1, $2, $3, 'pending', $4, clock_timestamp() + $5::int * interval '1 second')
       on conflict (meeting_id) do update set closed_at = excluded.closed_at, event_count = excluded.event_count,
       state = 'pending', lease_token = excluded.lease_token, lease_until = excluded.lease_until, result = null`,
    [a.meetingId, meeting.closed_at, count, token, SUMMARY_LEASE_SECONDS]);
    await client.query('commit');
    const input = source.reverse().join('\n');
    return { job: { token, language: snapshot.language, choice: snapshot.models.text,
      source: BigInt(count) > BigInt(source.length) ? `[Выборка сохранённых событий]\n${input}` : input } };
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}

export async function finishDesktopSummary(db: Db, a: DesktopSummaryFinish): Promise<DesktopSummaryResult> {
  const client = await db.connect();
  try {
    await client.query('begin');
    const meeting = await ownedMeeting(db, client, a, true);
    if (meeting.state !== 'closed') { await client.query('commit'); return { state: 'not_applicable' }; }
    const { count, stored } = await summaryVersion(client, a.meetingId);
    const text = stored?.current ? a.text : null;
    const result = await client.query(
      `update desktop_meeting_summaries set state = $3, result = $4, lease_token = null, lease_until = null
       where meeting_id = $1 and lease_token = $2 and state = 'pending' and lease_until > clock_timestamp()`,
    [a.meetingId, a.token, text ? 'ready' : 'failed', text]);
    await client.query('commit');
    if (!result.rowCount) return publicState(count, stored);
    if (!stored?.current) return { state: 'outdated' };
    return text ? { state: 'ready', text } : { state: 'failed' };
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}
