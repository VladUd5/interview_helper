import { CoreError, type MeetingEvent, type Snapshot } from '@ia/shared';
import type { Db } from './db.js';
import { isAllowed } from './auth/codes.js';
import { buildSnapshot } from './snapshot.js';
import { feed } from './events.js';

const RESUME_EVENTS = 200;

export async function openMeeting(db: Db, a: { userId: string; title: string; now: Date }): Promise<Snapshot> {
  const user = await db.query('select email from users where id = $1', [a.userId]);
  const email = user.rows[0]?.email as string | undefined;
  if (!email || !(await isAllowed(db, email))) throw new CoreError('access_denied', 'Доступ закрыт');
  const id = crypto.randomUUID();
  const client = await db.connect();
  try {
    await client.query('begin');
    await client.query(
      `update meetings set state = 'closed', close_reason = 'user', ended_at = $2 where user_id = $1 and state = 'active'`,
      [a.userId, a.now]);
    await client.query(
      `insert into meetings (id, user_id, title, started_at, state, last_event_at) values ($1, $2, $3, $4, 'active', $4)`,
      [id, a.userId, a.title, a.now]);
    await client.query('commit');
  } catch (e) {
    await client.query('rollback');
    throw e;
  } finally {
    client.release();
  }
  return buildSnapshot(db, a.userId, id);
}

export async function resumeMeeting(db: Db, meetingId: string, now: Date): Promise<{ snapshot: Snapshot; events: MeetingEvent[] }> {
  const notResumable = new CoreError('not_resumable', 'Встречу нельзя продолжить');
  if (!UUID.test(meetingId)) throw notResumable;
  const { rows } = await db.query('select user_id, state, close_reason from meetings where id = $1', [meetingId]);
  const m = rows[0];
  if (!m || (m.state === 'closed' && m.close_reason !== 'silence')) throw notResumable;
  if (m.state === 'closed') {
    // Resuming a meeting must not leave the user with two active ones.
    await db.query(
      `update meetings set state = 'closed', close_reason = 'user', ended_at = $2 where user_id = $1 and state = 'active'`,
      [m.user_id, now]);
    await db.query(
      `update meetings set state = 'active', close_reason = null, ended_at = null, last_event_at = $2 where id = $1`,
      [meetingId, now]);
  }
  const snapshot = await buildSnapshot(db, m.user_id, meetingId);
  return { snapshot, events: await feed(db, meetingId, RESUME_EVENTS) };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Repeated close is harmless: only an active meeting changes. */
export async function closeMeeting(db: Db, meetingId: string, reason: 'user' | 'node' | 'silence', now: Date): Promise<void> {
  if (!UUID.test(meetingId)) return;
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
