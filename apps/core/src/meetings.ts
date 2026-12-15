import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { CoreError, type MeetingEvent, type Snapshot } from '@ia/shared';
import type { Db } from './db.js';
import { assertAccountAccess, type AuthenticatedAccount } from './account-access.js';
import { checkMeetingPermission } from './meeting-permissions.js';
import { commercialPolicy } from './commercial-policy.js';
import { buildPinnedSnapshot, buildSnapshot } from './snapshot.js';
import { readDesktopContext } from './desktop-account.js';
import type { ActiveSession, EndSessionInput, SessionMeetingRef, StartedSession, StartSessionInput, ResumeSessionInput, ResumedSession, RuntimeCloseInput } from '@ia/shared';
import { feed } from './events.js';
import { isUuid } from './ids.js';

const RESUME_EVENTS = 200;

const closeActive = (c: PoolClient, userId: string, now: Date) => c.query(
  `update meetings set state = 'closed', close_reason = 'user', ended_at = $2 where user_id = $1 and state = 'active'`,
  [userId, now]);

export async function openMeeting(db: Db, a: { userId: string; title: string; now: Date }): Promise<Snapshot> {
  if (commercialPolicy(db).mode === 'commercial') throw new CoreError('access_denied');
  const id = crypto.randomUUID();
  const client = await db.connect();
  try {
    await client.query('begin');
    await assertAccountAccess(db, a.userId, { client, lock: true, requireConsent: true });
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
  if (commercialPolicy(db).mode === 'commercial' || !isUuid(meetingId)) throw notResumable;
  const found = await db.query('select user_id from meetings where id = $1', [meetingId]);
  if (!found.rows[0]) throw notResumable;
  const userId = found.rows[0].user_id as string;
  const client = await db.connect();
  try {
    await client.query('begin');
    await assertAccountAccess(db, userId, { client, lock: true });
    const { rows } = await client.query('select state, close_reason, session_epoch from meetings where id = $1 for update', [meetingId]);
    const m = rows[0];
    if (m?.session_epoch != null) throw notResumable;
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

/** Latest state events; meeting_open precedes auto_answer so a same-millisecond toggle wins the stable time sort. */
async function lastAutoAnswerState(db: Db, meetingId: string): Promise<MeetingEvent[]> {
  const { rows } = await db.query(
    `select distinct on (payload->>'kind') id, meeting_id, round(extract(epoch from at) * 1000) as at, type, payload
     from meeting_events where meeting_id = $1 and type = 'service' and payload->>'kind' in ('meeting_open', 'auto_answer')
     order by payload->>'kind' desc, at desc, id desc`, [meetingId]);
  return rows.map((r) => ({ ...r.payload, id: r.id, meetingId: r.meeting_id, at: Number(r.at), type: r.type }) as MeetingEvent);
}

/** Legacy nodes cannot close a desktop session without its current epoch and runtime. */
export async function closeMeeting(db: Db, meetingId: string, reason: 'user' | 'node' | 'silence', now: Date): Promise<void> {
  if (!isUuid(meetingId)) return;
  await db.query(
    `update meetings set state = 'closed', close_reason = $2, ended_at = $3
     where id = $1 and state = 'active' and session_epoch is null`,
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

// Stateless signed windows: querying status never writes state or refreshes meeting timers.
const COMMAND_WINDOW_MS = 5 * 60_000;
interface Lease { owner: string; scope: string; issued: number; expires: number; window: string }
const sessionConflict = () => new CoreError('not_resumable', 'Состояние встречи изменилось. Обновите статус');
function issueLease(secret: string, owner: string, scope: string, now: Date): string {
  if (!secret) throw new CoreError('unavailable');
  const payload = Buffer.from(JSON.stringify({ owner, scope, issued: now.getTime(),
    expires: now.getTime() + COMMAND_WINDOW_MS, window: crypto.randomUUID() } satisfies Lease)).toString('base64url');
  return `${payload}.${createHmac('sha256', secret).update(`desktop-command-v1.${payload}`).digest('base64url')}`;
}
function checkLease(secret: string, value: string, owner: string, scope: string, now: Date): void {
  if (!secret || typeof value !== 'string' || value.length > 2048) throw sessionConflict();
  const parts = value.split('.');
  if (parts.length !== 2) throw sessionConflict();
  const payload = parts[0]!;
  const wanted = createHmac('sha256', secret).update(`desktop-command-v1.${payload}`).digest();
  const given = Buffer.from(parts[1]!, 'base64url');
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) throw sessionConflict();
  let lease: Lease;
  try { lease = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Lease; }
  catch { throw sessionConflict(); }
  if (lease.owner !== owner || lease.scope !== scope || !Number.isSafeInteger(lease.issued)
    || !Number.isSafeInteger(lease.expires) || lease.issued > now.getTime() || lease.expires <= now.getTime()
    || lease.expires - lease.issued !== COMMAND_WINDOW_MS || !isUuid(lease.window)) throw sessionConflict();
}
function sessionRef(row: Record<string, any>, secret: string, now: Date): SessionMeetingRef {
  const epoch = Number(row.session_epoch ?? 0);
  return { meetingId: row.id, title: row.title, startedAtUnixMs: new Date(row.started_at).getTime(), state: row.state,
    epoch, contextRevision: row.context_revision ?? '', canContinue: false,
    canResume: row.state === 'active' && epoch > 0 && Boolean(row.context_revision) && Boolean(row.session_snapshot || row.has_snapshot),
    commandLease: epoch > 0 ? issueLease(secret, row.user_id, `${row.id}:${epoch}`, now) : '' };
}
/** Owner-scoped metadata only: no snapshot rebuild, resume, registration, or timer writes. */
export async function getActiveSession(db: Db, userId: string, secret: string, now: Date): Promise<ActiveSession> {
  await assertAccountAccess(db, userId, { requireConsent: true });
  const { rows } = await db.query(
    `select id, user_id, title, started_at, state, session_epoch, context_revision, session_snapshot is not null as has_snapshot from meetings
     where user_id = $1 order by (state = 'active') desc, started_at desc, id desc limit 1`, [userId]);
  return { meeting: rows[0] ? sessionRef(rows[0], secret, now) : null,
    startCommandLease: issueLease(secret, userId, 'start', now) };
}
function requestDigest(kind: 'start' | 'end' | 'resume', input: unknown): string {
  return createHash('sha256').update(JSON.stringify([kind, input])).digest('hex');
}
async function previousOperation<T>(client: PoolClient, userId: string, opId: string, kind: string, digest: string): Promise<T | undefined> {
  const { rows } = await client.query(
    'select kind, request_digest, result from desktop_session_operations where user_id = $1 and op_id = $2', [userId, opId]);
  if (!rows[0]) return undefined;
  if (rows[0].kind !== kind || rows[0].request_digest !== digest) throw sessionConflict();
  if (rows[0].result.deleted === true) throw new CoreError('not_found');
  return rows[0].result as T;
}
async function recordOperation(client: PoolClient, userId: string, opId: string, kind: string, digest: string, result: unknown): Promise<void> {
  await client.query(`insert into desktop_session_operations (user_id, op_id, kind, request_digest, result)
    values ($1, $2, $3, $4, $5::jsonb)`, [userId, opId, kind, digest, JSON.stringify(result)]);
}
/** The active-ID precondition, immutable input, effect and acknowledgement are one transaction. */
export async function startSession(db: Db, a: StartSessionInput, secret: string, now: Date, account?: AuthenticatedAccount): Promise<StartedSession> {
  if (!isUuid(a.opId) || !isUuid(a.runtimeId) || typeof a.contextRevision !== 'string' || !a.contextRevision
    || a.contextRevision.length > 200 || (a.replaceExpectedId !== undefined && !isUuid(a.replaceExpectedId))) throw new CoreError('invalid');
  checkLease(secret, a.commandLease, a.userId, 'start', now);
  const digest = requestDigest('start', { commandLease: a.commandLease, contextRevision: a.contextRevision,
    replaceExpectedId: a.replaceExpectedId ?? null });
  const receivedAt = Date.now();
  const effectTime = () => new Date(now.getTime() + Math.max(0, Date.now() - receivedAt));
  const client = await db.connect();
  try {
    await client.query('begin');
    await assertAccountAccess(db, a.userId, { client, lock: true, requireConsent: true });
    const previous = await previousOperation<StartedSession>(client, a.userId, a.opId, 'start', digest);
    if (previous) {
      await checkMeetingPermission(db, client, { userId: a.userId, opId: a.opId, operation: 'start', account,
        snapshot: previous.snapshot, now: effectTime(), replayEpoch: previous.meeting.epoch });
      await client.query('commit');
      return previous;
    }
    // Existing website writers do not lock users: table SHARE locks also cover insertion of the first context/settings.
    // Keep the section short and release atomically at commit; do not change legacy write semantics.
    await client.query('lock table contexts, user_settings, documents, document_fragments, catalog_models, app_defaults in share mode');
    const context = await readDesktopContext(client, a.userId);
    if (context.revision !== a.contextRevision) throw sessionConflict();
    const { rows: active } = await client.query("select id from meetings where user_id = $1 and state = 'active' for update", [a.userId]);
    if (active.length > 1 || (active[0]?.id ?? null) !== (a.replaceExpectedId ?? null)) throw sessionConflict();
    const id = crypto.randomUUID();
    const snapshot = await buildPinnedSnapshot(client, a.userId, id);
    const bind = await checkMeetingPermission(db, client, { userId: a.userId, opId: a.opId,
      operation: 'start', snapshot, account, now: effectTime() });
    checkLease(secret, a.commandLease, a.userId, 'start', effectTime());
    if (a.replaceExpectedId) await client.query(
      "update meetings set state = 'closed', close_reason = 'user', ended_at = $3 where id = $1 and user_id = $2 and state = 'active'",
      [a.replaceExpectedId, a.userId, now]);
    const { rows } = await client.query(
      `insert into meetings (id, user_id, title, started_at, state, last_event_at,
        session_snapshot, context_revision, session_epoch, session_runtime_id)
       values ($1, $2, $3, $4, 'active', $4, $5::jsonb, $6, 1, $7) returning *`,
      [id, a.userId, context.title ?? 'Встреча', now, JSON.stringify(snapshot), context.revision, a.runtimeId]);
    await bind?.(1);
    const result: StartedSession = { meeting: sessionRef(rows[0], secret, now), snapshot, runtimeId: a.runtimeId };
    await recordOperation(client, a.userId, a.opId, 'start', digest, result);
    await client.query('commit');
    return result;
  } catch (e) { await client.query('rollback'); throw e; }
  finally { client.release(); }
}
/** Repeated end returns its durable result; it never closes a different active meeting. */
export async function endSession(db: Db, a: EndSessionInput, secret: string, now: Date): Promise<SessionMeetingRef> {
  if (!isUuid(a.meetingId) || !isUuid(a.opId) || !Number.isSafeInteger(a.expectedEpoch) || a.expectedEpoch < 1) throw new CoreError('invalid');
  checkLease(secret, a.commandLease, a.userId, `${a.meetingId}:${a.expectedEpoch}`, now);
  const digest = requestDigest('end', { meetingId: a.meetingId, expectedEpoch: a.expectedEpoch, commandLease: a.commandLease });
  const receivedAt = Date.now();
  const effectTime = () => new Date(now.getTime() + Math.max(0, Date.now() - receivedAt));
  const client = await db.connect();
  try {
    await client.query('begin');
    await assertAccountAccess(db, a.userId, { client, lock: true });
    const previous = await previousOperation<SessionMeetingRef>(client, a.userId, a.opId, 'end', digest);
    if (previous) { await client.query('commit'); return previous; }
    const { rows } = await client.query('select * from meetings where id = $1 and user_id = $2 for update', [a.meetingId, a.userId]);
    const row = rows[0];
    if (!row) throw new CoreError('not_found');
    if (Number(row.session_epoch) !== a.expectedEpoch) throw sessionConflict();
    checkLease(secret, a.commandLease, a.userId, `${a.meetingId}:${a.expectedEpoch}`, effectTime());
    if (row.state === 'active') await client.query(
      "update meetings set state = 'closed', close_reason = 'user', ended_at = $3 where id = $1 and user_id = $2", [a.meetingId, a.userId, now]);
    const result = sessionRef({ ...row, state: 'closed' }, secret, now);
    await recordOperation(client, a.userId, a.opId, 'end', digest, result);
    await client.query('commit');
    return result;
  } catch (e) { await client.query('rollback'); throw e; }
  finally { client.release(); }
}

/** Restore only the same owned active record, using its immutable pinned input. Never rebuild or displace another ID. */
export async function resumeSession(db: Db, a: ResumeSessionInput, secret: string, now: Date, account?: AuthenticatedAccount): Promise<ResumedSession> {
  if (!isUuid(a.meetingId) || !isUuid(a.opId) || !isUuid(a.runtimeId)
    || !Number.isSafeInteger(a.expectedEpoch) || a.expectedEpoch < 1 || a.expectedEpoch >= Number.MAX_SAFE_INTEGER
    || typeof a.contextRevision !== 'string' || !a.contextRevision || a.contextRevision.length > 200) throw new CoreError('invalid');
  checkLease(secret, a.commandLease, a.userId, `${a.meetingId}:${a.expectedEpoch}`, now);
  const digest = requestDigest('resume', { meetingId: a.meetingId, expectedEpoch: a.expectedEpoch,
    contextRevision: a.contextRevision, commandLease: a.commandLease });
  const receivedAt = Date.now();
  const effectTime = () => new Date(now.getTime() + Math.max(0, Date.now() - receivedAt));
  const client = await db.connect();
  try {
    await client.query('begin');
    await assertAccountAccess(db, a.userId, { client, lock: true, requireConsent: true });
    const previous = await previousOperation<ResumedSession>(client, a.userId, a.opId, 'resume', digest);
    if (previous) {
      await checkMeetingPermission(db, client, { userId: a.userId, opId: a.opId, operation: 'resume', account,
        snapshot: previous.snapshot, now: effectTime(), replayEpoch: previous.meeting.epoch });
      await client.query('commit');
      return previous;
    }
    const { rows: active } = await client.query("select * from meetings where user_id = $1 and state = 'active' for update", [a.userId]);
    const row = active[0];
    if (active.length !== 1 || row.id !== a.meetingId || Number(row.session_epoch) !== a.expectedEpoch
      || row.context_revision !== a.contextRevision || !row.session_snapshot) throw sessionConflict();
    const snapshot = row.session_snapshot as Snapshot;
    if (snapshot.meetingId !== a.meetingId || snapshot.userId !== a.userId) throw sessionConflict();
    const bind = await checkMeetingPermission(db, client, { userId: a.userId, opId: a.opId,
      operation: 'resume', snapshot, account, now: effectTime() });
    checkLease(secret, a.commandLease, a.userId, `${a.meetingId}:${a.expectedEpoch}`, effectTime());
    const { rows } = await client.query(
      `update meetings set session_epoch = session_epoch + 1, session_runtime_id = $5, last_event_at = $6
       where id = $1 and user_id = $2 and state = 'active' and session_epoch = $3 and context_revision = $4 returning *`,
      [a.meetingId, a.userId, a.expectedEpoch, a.contextRevision, a.runtimeId, now]);
    if (!rows[0]) throw sessionConflict();
    const events = await feed(client, a.meetingId, RESUME_EVENTS);
    await bind?.(a.expectedEpoch + 1);
    const result: ResumedSession = { meeting: sessionRef(rows[0], secret, effectTime()), snapshot, events, runtimeId: a.runtimeId };
    await recordOperation(client, a.userId, a.opId, 'resume', digest, result);
    await client.query('commit');
    return result;
  } catch (e) { await client.query('rollback'); throw e; }
  finally { client.release(); }
}

/** A stale node timer must never close an epoch claimed by another runtime. */
export async function closeSessionRuntime(db: Db, a: RuntimeCloseInput, now: Date): Promise<{ closed: boolean }> {
  if (!isUuid(a.userId) || !isUuid(a.meetingId) || !isUuid(a.runtimeId)
    || !Number.isSafeInteger(a.expectedEpoch) || a.expectedEpoch < 1 || !['user', 'node'].includes(a.reason)) throw new CoreError('invalid');
  const { rowCount } = await db.query(
    `update meetings set state = 'closed', close_reason = $5, ended_at = $6
     where id = $1 and user_id = $2 and state = 'active' and session_epoch = $3 and session_runtime_id = $4`,
    [a.meetingId, a.userId, a.expectedEpoch, a.runtimeId, a.reason, now]);
  return { closed: rowCount === 1 };
}
