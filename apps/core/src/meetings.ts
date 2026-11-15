import type { PoolClient } from 'pg';
import { CoreError, type MeetingEvent, type Snapshot } from '@ia/shared';
import type { Db } from './db.js';
import { isAllowed } from './auth/codes.js';
import { buildSnapshot } from './snapshot.js';
import { feed } from './events.js';
import { isUuid } from './ids.js';

const RESUME_EVENTS = 200;

const closeActive = (c: PoolClient, userId: string, now: Date) => c.query(
  `update meetings set state = 'closed', close_reason = 'user', ended_at = $2 where user_id = $1 and state = 'active'`,
  [userId, now]);

export async function openMeeting(db: Db, a: { userId: string; title: string; now: Date }): Promise<Snapshot> {
  const user = await db.query('select email from users where id = $1', [a.userId]);
  const email = user.rows[0]?.email as string | undefined;
  if (!email || !(await isAllowed(db, email))) throw new CoreError('access_denied', 'Доступ закрыт');
  const id = crypto.randomUUID();
  const client = await db.connect();
  try {
    await client.query('begin');
    await client.query('select 1 from users where id = $1 for update', [a.userId]);
    await closeActive(client, a.userId, a.now);
    await client.query(
      `insert into meetings (id, user_id, title, started_at, state, last_event_at) values ($1, $2, $3, $4, 'active', $4)`,
      [id, a.userId, a.title, a.now]);
    // Built before commit: a failure (e.g. no default models) must roll back, leaving the previous meeting active.
    const snapshot = await buildSnapshot(client, a.userId, id);
    await client.query('commit');
    return snapshot;
  } catch (e) {
    await client.query('rollback');
    throw e;
  } finally {
    client.release();
  }
}

export async function resumeMeeting(db: Db, meetingId: string, now: Date): Promise<{ snapshot: Snapshot; events: MeetingEvent[] }> {
  const notResumable = new CoreError('not_resumable', 'Встречу нельзя продолжить');
  if (!isUuid(meetingId)) throw notResumable;
  const found = await db.query('select user_id from meetings where id = $1', [meetingId]);
  if (!found.rows[0]) throw notResumable;
  const userId = found.rows[0].user_id as string;
  const client = await db.connect();
  try {
    await client.query('begin');
    await client.query('select 1 from users where id = $1 for update', [userId]);
    const { rows } = await client.query('select state, close_reason from meetings where id = $1 for update', [meetingId]);
    const m = rows[0];
    if (!m || (m.state === 'closed' && m.close_reason !== 'silence')) throw notResumable;
    if (m.state === 'closed') {
      // Resuming must not leave the user with two active meetings.
      await closeActive(client, userId, now);
      await client.query(
        `update meetings set state = 'active', close_reason = null, ended_at = null, last_event_at = $2
         where id = $1 and state = 'closed' and close_reason = 'silence'`,
        [meetingId, now]);
    }
    await client.query('commit');
  } catch (e) {
    await client.query('rollback');
    throw e;
  } finally {
    client.release();
  }
  const snapshot = await buildSnapshot(db, userId, meetingId);
  const events = [...(await feed(db, meetingId, RESUME_EVENTS)), ...(await lastAutoAnswerState(db, meetingId))];
  return { snapshot, events: events.sort((x, y) => x.at - y.at) };
}

/** The latest meeting_open and the latest auto_answer service events: the node reads the auto-answer state from them. */
async function lastAutoAnswerState(db: Db, meetingId: string): Promise<MeetingEvent[]> {
  const { rows } = await db.query(
    `select distinct on (payload->>'kind') id, meeting_id, round(extract(epoch from at) * 1000) as at, type, payload
     from meeting_events where meeting_id = $1 and type = 'service' and payload->>'kind' in ('meeting_open', 'auto_answer')
     order by payload->>'kind', at desc, id desc`, [meetingId]);
  return rows.map((r) => ({ ...r.payload, id: r.id, meetingId: r.meeting_id, at: Number(r.at), type: r.type }) as MeetingEvent);
}

/** Repeated close is harmless: only an active meeting changes. */
export async function closeMeeting(db: Db, meetingId: string, reason: 'user' | 'node' | 'silence', now: Date): Promise<void> {
  if (!isUuid(meetingId)) return;
  await db.query(
    `update meetings set state = 'closed', close_reason = $2, ended_at = $3 where id = $1 and state = 'active'`,
    [meetingId, reason, now]);
}

export async function listActive(db: Db): Promise<{ id: string; userId: string; email: string; startedAt: Date; lastEventAt: Date }[]> {
  const { rows } = await db.query(
    `select m.id, m.user_id, u.email, m.started_at, m.last_event_at from meetings m join users u on u.id = m.user_id
     where m.state = 'active' order by m.started_at`);
  return rows.map((r) => ({ id: r.id, userId: r.user_id, email: r.email, startedAt: r.started_at, lastEventAt: r.last_event_at }));
}

export async function closeSilent(db: Db, now: Date, olderThanMs: number): Promise<number> {
  const { rowCount } = await db.query(
    `update meetings set state = 'closed', close_reason = 'silence', ended_at = $1
     where state = 'active' and last_event_at < $2`,
    [now, new Date(now.getTime() - olderThanMs)]);
  return rowCount ?? 0;
}
