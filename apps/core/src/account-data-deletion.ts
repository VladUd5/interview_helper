import { randomUUID } from 'node:crypto';
import { CoreError } from '@ia/shared';
import { z } from 'zod';
import { assertAccountAccess, assertAccountSession, inAccountTransaction, type AuthenticatedAccount } from './account-access.js';
import { commercialPolicy } from './commercial-policy.js';
import type { Db } from './db.js';
import { defaultQueryVectorCache } from './document-retrieval.js';
import { purgeQueuedMeetingFiles, removeMeetingFiles } from './files.js';

type Queryable = Pick<Db, 'query'>;
const requestSchema = z.strictObject({ confirmation: z.literal('DELETE'), version: z.literal(1) });
const MS_PER_DAY = 86_400_000;
const RETENTION_BATCH = 20;
const DELETION_JOB_RECEIPT_DAYS = 30;
const MAX_RETRY_DELAY_SECONDS = 300;

async function eraseMeetingRows(client: Queryable, ids: string[]): Promise<void> {
  if (!ids.length) return;
  await client.query('delete from files where meeting_id = any($1::uuid[])', [ids]);
  await client.query('delete from meeting_events where meeting_id = any($1::uuid[])', [ids]);
  // The delete trigger puts each directory in the durable file-cleanup queue.
  await client.query('delete from meetings where id = any($1::uuid[])', [ids]);
}

async function eraseBilling(client: Queryable, ownerId: string, now: Date, billingDays: number): Promise<void> {
  if (billingDays > 0) {
    await client.query(
      `insert into erased_account_payments (processor_reference, amount_minor, refunded_minor, currency, paid_at, expires_at)
       select o.provider_payment_id, o.amount_minor,
         coalesce((select sum(r.amount_minor) from billing_refunds r where r.order_id = o.id), 0),
         o.currency, o.paid_at, o.paid_at + $3::int * interval '1 day'
       from billing_orders o
       where o.user_id = $1 and o.paid_at + $3::int * interval '1 day' > $2`,
      [ownerId, now, billingDays],
    );
  }
  await client.query('delete from usage_reservations where user_id = $1', [ownerId]);
  await client.query('delete from access_grants where user_id = $1', [ownerId]);
  await client.query('delete from billing_orders where user_id = $1', [ownerId]);
}

/** Destroy content and remove meeting/worker leases in the same commit as revocation. */
export async function requestAccountDeletion(
  db: Db, account: AuthenticatedAccount, input: unknown, now = new Date(),
): Promise<{ status: 'deleting' }> {
  if (!requestSchema.safeParse(input).success) throw new CoreError('invalid', 'Подтвердите удаление аккаунта');
  const ownerId = account.user.id;
  const receivedAt = Date.now();
  await inAccountTransaction(db, async client => {
    const { rows: [owner] } = await client.query<{ email: string }>(
      'select email from users where id = $1 for update', [ownerId],
    );
    if (!owner) throw new CoreError('not_found');
    // A duplicate request authenticated before the first commit must not enqueue again.
    if ((await client.query('select 1 from account_deletion_jobs where owner_id = $1', [ownerId])).rowCount) return;

    await assertAccountAccess(db, ownerId, { client });
    const effectTime = new Date(+now + Math.max(0, Date.now() - receivedAt));
    await assertAccountSession(db, client, account, effectTime, true);
    await client.query(
      `insert into account_access (user_id, state, created_at, updated_at)
       values ($1, 'deleting', $2, $2)
       on conflict (user_id) do update
       set state = 'deleting', updated_at = excluded.updated_at, consent_version = null, consented_at = null`,
      [ownerId, effectTime],
    );
    await client.query(
      `insert into account_deletion_jobs (id, owner_id, requested_at, available_at)
       values ($1, $2, $3, $3)`, [randomUUID(), ownerId, effectTime],
    );
    await client.query('update account_sessions set revoked_at = $2 where user_id = $1 and revoked_at is null', [ownerId, effectTime]);
    await client.query('delete from desktop_auth_handoffs where user_id = $1', [ownerId]);
    await client.query('delete from account_credentials where user_id = $1', [ownerId]);
    await client.query('delete from allowed_emails where email = $1', [owner.email]);
    await client.query('delete from login_codes where email = $1', [owner.email]);

    // Removing meetings at the revocation commit also fences legacy runtimes,
    // queued review claims, and already-issued review/summary leases.
    const { rows: meetings } = await client.query<{ id: string }>(
      'select id from meetings where user_id = $1 order by id for update', [ownerId],
    );
    await eraseMeetingRows(client, meetings.map(row => row.id));
    await client.query('delete from desktop_session_operations where user_id = $1', [ownerId]);
    await client.query('delete from job_goals where user_id = $1', [ownerId]); // Includes sessions, turns and jobs.
    await client.query(
      `insert into erased_fake_application_operations (operation_id, expires_at)
       select id, $2::timestamptz + interval '1 day' from job_applications where owner_id = $1`, [ownerId, effectTime],
    );
    await client.query(
      `delete from fake_application_receipts r using job_applications a
        where r.operation_id = a.id and a.owner_id = $1`, [ownerId],
    );
    await client.query('delete from job_applications where owner_id = $1', [ownerId]);
    await client.query('delete from application_accounts where owner_id = $1', [ownerId]);
    await client.query('delete from hh_actions_log where user_id = $1', [ownerId]);
    await client.query('delete from hh_jobs where user_id = $1', [ownerId]);
    await client.query('delete from hh_daily_counters where user_id = $1', [ownerId]);
    await client.query('delete from hh_autopilot_settings where user_id = $1', [ownerId]);
    await client.query('delete from hh_sessions where user_id = $1', [ownerId]);
    await client.query('delete from documents where user_id = $1', [ownerId]);
    await client.query('delete from user_embedding_settings where user_id = $1', [ownerId]);
    await client.query('delete from embedding_usage_daily where scope = $1', [`user:${ownerId}`]);
    await client.query('delete from contexts where user_id = $1', [ownerId]);
    await client.query('delete from user_settings where user_id = $1', [ownerId]);
    await eraseBilling(client, ownerId, effectTime, commercialPolicy(db).retention.billingDays);
  });
  defaultQueryVectorCache.clearForUser(ownerId);
  return { status: 'deleting' };
}

export type AccountDeletionProgress = 'idle' | 'pending' | 'retry' | 'deleted';

/** Row lock acts as a crash-released lease; a savepoint persists failures with backoff. */
export async function runAccountDeletion(
  db: Db, now: Date, filesDir?: string, signal?: AbortSignal,
): Promise<AccountDeletionProgress> {
  return inAccountTransaction(db, async client => {
    const { rows: [job] } = await client.query<{ id: string; owner_id: string; attempts: number }>(
      `select id, owner_id, attempts from account_deletion_jobs
       where finished_at is null and available_at <= $1
       order by available_at, id limit 1 for update skip locked`, [now],
    );
    if (!job || signal?.aborted) return 'idle';
    await client.query('savepoint deletion_attempt');
    try {
      if (filesDir !== undefined) await purgeQueuedMeetingFiles(client, filesDir, job.owner_id);
      const pending = await client.query('select 1 from desktop_history_file_deletions where owner_id = $1 limit 1', [job.owner_id]);
      if (pending.rowCount) {
        if (!filesDir) throw new Error('Meeting storage is not configured');
        // Yield between file batches so another owner's request can run.
        await client.query('update account_deletion_jobs set available_at = $2 where id = $1', [job.id, now]);
        return 'pending';
      }
      signal?.throwIfAborted();
      // This FK-backed delete verifies that no non-cascading dependent rows
      // were overlooked. Session/account records cascade, including credentials.
      await client.query(
        'update account_deletion_jobs set owner_id = null, finished_at = $2 where id = $1', [job.id, now],
      );
      const deleted = await client.query('delete from users where id = $1 returning email', [job.owner_id]);
      if (deleted.rowCount !== 1) throw new Error('Missing deletion owner');
      await client.query('delete from login_codes where email = $1', [deleted.rows[0].email]);
      return 'deleted';
    } catch (error) {
      await client.query('rollback to savepoint deletion_attempt');
      if (signal?.aborted) throw error;
      const delay = Math.min(MAX_RETRY_DELAY_SECONDS, 2 ** Math.min(job.attempts + 1, 9));
      await client.query(
        `update account_deletion_jobs set attempts = least(attempts, 1000000000) + 1,
         available_at = $2::timestamptz + $3::int * interval '1 second' where id = $1`,
        [job.id, now, delay],
      );
      return 'retry';
    }
  });
}

/** With no approved commercial schedule, keep beta user content untouched. */
export async function runAccountRetention(
  db: Db, now: Date, options?: { filesDir?: string; mediaRetentionDays?: number },
): Promise<void> {
  const policy = commercialPolicy(db);
  await db.query('delete from erased_fake_application_operations where expires_at <= $1', [now]);
  await db.query('delete from erased_account_payments where expires_at <= $1', [now]);
  await db.query('delete from account_deletion_jobs where finished_at < $1', [
    new Date(+now - DELETION_JOB_RECEIPT_DAYS * MS_PER_DAY),
  ]);
  if (policy.mode !== 'commercial') return;
  const textCutoff = new Date(+now - policy.retention.dataDays * MS_PER_DAY);
  await inAccountTransaction(db, async client => {
    const { rows } = await client.query<{ id: string }>(
      `select id from meetings where state = 'closed' and greatest(ended_at, last_event_at) < $1
       order by ended_at, id limit $2 for update skip locked`, [textCutoff, RETENTION_BATCH],
    );
    const ids = rows.map(row => row.id);
    if (!ids.length) return;
    await client.query(
      `update desktop_session_operations set result = '{"deleted":true}'::jsonb
       where coalesce(result->'meeting'->>'meetingId', result->>'meetingId') = any($1::text[])`, [ids],
    );
    await eraseMeetingRows(client, ids);
  });
  const filesDir = options?.filesDir;
  const days = options?.mediaRetentionDays ?? policy.retention.dataDays;
  if (!filesDir || !Number.isInteger(days) || days < 1) return;
  const mediaCutoff = new Date(+now - days * MS_PER_DAY);
  await inAccountTransaction(db, async client => {
    const { rows } = await client.query<{ id: string }>(
      `select id from meetings
       where state = 'closed' and greatest(ended_at, last_event_at) < $1 and media_erased_at is null
       order by ended_at, id limit $2 for update skip locked`, [mediaCutoff, RETENTION_BATCH],
    );
    for (const { id } of rows) {
      await removeMeetingFiles(filesDir, id);
      await client.query('delete from files where meeting_id = $1', [id]);
      await client.query('update meetings set media_erased_at = $2 where id = $1', [id, now]);
    }
  });
}
