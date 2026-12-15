import { CoreError, type Snapshot } from '@ia/shared';
import { z } from 'zod';
import {
  assertAccountAccess, assertAccountSession, inAccountTransaction, type AuthenticatedAccount,
} from './account-access.js';
import { commercialPolicy } from './commercial-policy.js';
import type { Db } from './db.js';
import { requireEntitlement } from './entitlements.js';
import { readMeetingGoal } from './practice.js';

type Queryable = Pick<Db, 'query'>;
const PRECHECK_TTL_MS = 5 * 60_000;
const betaVersion = 'beta-capture-v1';
const preflightBody = z.strictObject({
  operation: z.enum(['start', 'resume']), opId: z.string().uuid(),
  version: z.string().min(1).max(80).nullable(), goalId: z.string().uuid().optional(),
});
const goalBody = z.strictObject({ goalId: z.string().uuid().nullable() });
const changed = (): never => {
  throw new CoreError('access_denied', 'Повторите проверку и подтвердите условия перед началом встречи');
};
const versionFor = (db: Db) => commercialPolicy(db).mode === 'commercial' ? commercialPolicy(db).policyVersion : betaVersion;

export async function nextMeetingGoal(db: Db, userId: string, client: Queryable = db) {
  const { rows: [selection] } = await client.query<{ id: string }>(
    `select g.id from next_meeting_goals n join job_goals g on (g.user_id,g.id)=(n.user_id,n.goal_id)
       where n.user_id=$1 and g.archived_at is null`, [userId]);
  return { goal: selection ? await readMeetingGoal(db, userId, selection.id, client) : null };
}

export async function selectMeetingGoal(db: Db, account: AuthenticatedAccount, input: unknown, now: Date) {
  const { goalId } = goalBody.parse(input);
  const userId = account.user.id;
  return inAccountTransaction(db, async client => {
    await assertAccountAccess(db, userId, { client, lock: true });
    await assertAccountSession(db, client, account, now);
    if (!goalId) {
      await client.query('delete from next_meeting_goals where user_id=$1', [userId]);
      return { goal: null };
    }
    const goal = await readMeetingGoal(db, userId, goalId, client);
    await client.query(
      `insert into next_meeting_goals (user_id,goal_id) values ($1,$2)
       on conflict (user_id) do update set goal_id=excluded.goal_id`, [userId, goal.id]);
    return { goal };
  });
}

export async function preflightMeeting(db: Db, account: AuthenticatedAccount, input: unknown, now: Date) {
  const { operation, opId, version, goalId } = preflightBody.parse(input);
  const userId = account.user.id;
  const policy = commercialPolicy(db);
  if (version !== (policy.mode === 'commercial' ? policy.policyVersion : null) || (operation === 'resume' && goalId)) {
    return changed();
  }
  return inAccountTransaction(db, async client => {
    await assertAccountAccess(db, userId, { client, lock: true, requireConsent: true });
    await assertAccountSession(db, client, account, now);
    await requireEntitlement(db, client, userId, { now });
    const { rows: [prior] } = await client.query(
      `select operation, goal_id, meeting_id, policy_version, account_session_id
         from meeting_permissions where user_id=$1 and op_id=$2`, [userId, opId]);
    if (prior && (prior.operation !== operation || prior.policy_version !== versionFor(db)
      || prior.account_session_id !== (account.sessionId ?? null) || prior.goal_id !== (goalId ?? null))) return changed();
    // A delivery retry must not rewrite the time or goal on an already acknowledged command.
    if (prior?.meeting_id) return { ok: true };
    if (operation === 'start') {
      const { goal } = await nextMeetingGoal(db, userId, client);
      if (goal?.id !== goalId) return changed();
      if (goal?.contextId && !(await client.query(
        'select 1 from contexts where user_id=$1 and active and id=$2', [userId, goal.contextId])).rowCount) {
        throw new CoreError('invalid', 'Выберите в кабинете активный контекст этой цели или снимите выбор цели');
      }
    }
    await client.query(
      `delete from meeting_permissions where user_id=$1 and meeting_id is null and acknowledged_at < $2`,
      [userId, new Date(now.getTime() - PRECHECK_TTL_MS)]);
    await client.query(
      `insert into meeting_permissions (user_id,op_id,operation,policy_version,acknowledged_at,account_session_id,goal_id,goal_revision)
       values ($1,$2,$3,$4,$5,$6,$7,(select updated_at from job_goals where user_id=$1 and id=$7))
       on conflict (user_id,op_id) do update set acknowledged_at=excluded.acknowledged_at, goal_revision=excluded.goal_revision
       where meeting_permissions.meeting_id is null`,
      [userId, opId, operation, versionFor(db), now, account.sessionId ?? null, goalId ?? null]);
    return { ok: true };
  });
}

/** Invoked under the owner lock, in the same transaction as the desktop session CAS. */
export async function checkMeetingPermission(db: Db, client: Queryable, command: {
  userId: string; opId: string; operation: 'start' | 'resume'; account?: AuthenticatedAccount;
  snapshot: Snapshot; now: Date; replayEpoch?: number;
}) {
  const { userId, opId, operation, account, snapshot, now, replayEpoch } = command;
  const mandatory = commercialPolicy(db).mode === 'commercial';
  if (mandatory && (!account?.sessionId || account.user.id !== userId)) return changed();
  if (account) await assertAccountSession(db, client, account, now);
  const { rows: [permission] } = await client.query(
    `select p.*, g.updated_at is not distinct from p.goal_revision as goal_fresh
       from meeting_permissions p left join job_goals g on g.id=p.goal_id and g.user_id=p.user_id and g.archived_at is null
       where p.user_id=$1 and p.op_id=$2 for update of p`, [userId, opId]);
  // Existing beta clients have no declaration endpoint. Never synthesize consent for them.
  if (!permission && !mandatory) return;
  if (!permission || permission.policy_version !== versionFor(db) || permission.operation !== operation
    || (mandatory && permission.account_session_id !== account!.sessionId)) return changed();
  const { speech, fast, text, vision } = snapshot.models;
  await requireEntitlement(db, client, userId, {
    now, modelKeys: [speech, fast, text.primary, ...text.fallbacks, vision.primary, ...vision.fallbacks].map(m => m.key),
  });
  if (replayEpoch !== undefined) {
    if (permission.meeting_id !== snapshot.meetingId || Number(permission.session_epoch) !== replayEpoch) return changed();
    return;
  }
  const age = now.getTime() - permission.acknowledged_at.getTime();
  if (permission.meeting_id || age > PRECHECK_TTL_MS || age < 0 || !permission.goal_fresh) return changed();
  const { goal } = operation === 'start' ? await nextMeetingGoal(db, userId, client) : { goal: null };
  if ((goal?.id ?? null) !== permission.goal_id) return changed();
  if (goal?.contextId && !(await client.query(
    'select 1 from contexts where user_id=$1 and active and id=$2', [userId, goal.contextId])).rowCount) return changed();
  return async (epoch: number) => {
    await client.query(
      'update meeting_permissions set meeting_id=$3,session_epoch=$4 where user_id=$1 and op_id=$2',
      [userId, opId, snapshot.meetingId, epoch]);
    if (goal) {
      await client.query('update meetings set goal_snapshot=$2 where id=$1 and user_id=$3', [snapshot.meetingId, goal, userId]);
      await client.query('delete from next_meeting_goals where user_id=$1 and goal_id=$2', [userId, goal.id]);
    }
  };
}
