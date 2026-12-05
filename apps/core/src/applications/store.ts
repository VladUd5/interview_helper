import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { Db } from '../db.js';

export type Status = 'draft' | 'queued' | 'dispatching' | 'submitted' | 'rejected' | 'cancelled' | 'failed' | 'unknown';
export interface Vacancy { id: string; title: string; employer: string }
export interface Resume { id: string; title: string; version: number }
interface Account { id: string; platform: 'fake'; title: string; enabled: boolean }
export interface Preview {
  platform: 'fake';
  account: { id: string; title: string };
  vacancy: Vacancy;
  resume: Resume;
  letter: string;
}
export interface ApplicationRow {
  id: string;
  owner_id: string;
  account_id: string;
  status: Status;
  version: number;
  confirmed_version: number | null;
  preview: Preview;
  receipt: string | null;
}
interface ApplicationEvent {
  sequence: string;
  status: Status;
  code: string;
  version: number;
  at: string;
}

export class ApplicationError extends Error {
  constructor(readonly code: 'not_found' | 'version_conflict' | 'state_conflict' | 'key_conflict',
    readonly status?: Status) {
    super(code);
  }
}

export async function transaction<T>(db: Db, action: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  let discard = false;
  try {
    await client.query('begin');
    const result = await action(client);
    await client.query('commit');
    return result;
  } catch (error) {
    try {
      await client.query('rollback');
    } catch {
      // A connection with unknown transaction state must not return to the idle pool.
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

export async function listAccounts(db: Db, owner: string): Promise<Account[]> {
  return (await db.query<Account>(
    'select id, platform, title, enabled from application_accounts where owner_id = $1 order by title, id', [owner],
  )).rows;
}

export async function readAccount(db: Db | PoolClient, owner: string, accountId: string) {
  const { rows: [account] } = await db.query<Account>(
    'select id, platform, title, enabled from application_accounts where owner_id = $1 and id = $2', [owner, accountId],
  );
  if (!account) throw new ApplicationError('not_found');
  const { rows: resumes } = await db.query<Resume>(
    `select id, title, version from application_resumes
     where owner_id = $1 and account_id = $2 order by title, id`, [owner, accountId],
  );
  return { ...account, resumes };
}

function summary({ id, status, version, preview, receipt }: ApplicationRow) {
  return { id, status, version, preview, receipt };
}

export async function recordEvent(client: PoolClient, row: ApplicationRow, code: string) {
  await client.query(
    'insert into application_events (application_id, status, code, version) values ($1, $2, $3, $4)',
    [row.id, row.status, code, row.version],
  );
}

export async function createDraft(db: Db, owner: string,
  { accountId, vacancy, resumeId, letter }: { accountId: string; vacancy: Vacancy; resumeId: string; letter: string }) {
  return transaction(db, async (client) => {
    const account = await readAccount(client, owner, accountId);
    const resume = account.resumes.find(({ id }) => id === resumeId);
    if (!resume) throw new ApplicationError('not_found');
    const preview: Preview = {
      platform: account.platform, account: { id: account.id, title: account.title }, vacancy, resume, letter,
    };
    const args = [owner, accountId, vacancy.id];
    const { rows: [row] } = await client.query<ApplicationRow>(
      `insert into job_applications (owner_id, account_id, vacancy_id, resume_id, preview) values ($1,$2,$3,$4,$5)
       on conflict (owner_id, account_id, vacancy_id) do nothing returning *`, [...args, resumeId, preview],
    );
    if (row) {
      await recordEvent(client, row, 'draft_created');
      return { application: summary(row), created: true };
    }
    // A separate statement sees the concurrent insert after ON CONFLICT has waited for its commit.
    const { rows: [existing] } = await client.query<ApplicationRow>(
      'select * from job_applications where owner_id = $1 and account_id = $2 and vacancy_id = $3', args,
    );
    if (!existing) throw new ApplicationError('not_found');
    return { application: summary(existing), created: false };
  });
}

async function lockApplication(client: PoolClient, owner: string, id: string): Promise<ApplicationRow> {
  const { rows: [row] } = await client.query<ApplicationRow>(
    'select * from job_applications where owner_id = $1 and id = $2 for update', [owner, id],
  );
  if (!row) throw new ApplicationError('not_found');
  return row;
}

export async function editDraft(db: Db, owner: string, id: string, version: number, resumeId: string, letter: string) {
  return transaction(db, async (client) => {
    const row = await lockApplication(client, owner, id);
    if (row.status !== 'draft') throw new ApplicationError('state_conflict', row.status);
    if (row.version !== version) throw new ApplicationError('version_conflict');
    const account = await readAccount(client, owner, row.account_id);
    const resume = account.resumes.find((entry) => entry.id === resumeId);
    if (!resume) throw new ApplicationError('not_found');
    const { rows: [updated] } = await client.query<ApplicationRow>(
      `update job_applications set preview = $2, resume_id = $3, version = version + 1, updated_at = clock_timestamp()
       where id = $1 returning *`, [id, { ...row.preview, resume, letter }, resumeId],
    );
    await recordEvent(client, updated!, 'draft_edited');
    return summary(updated!);
  });
}

export async function confirm(db: Db, owner: string, id: string, version: number, key: string): Promise<string> {
  const fingerprint = createHash('sha256').update(JSON.stringify([id, version])).digest('hex');
  return transaction(db, async (client) => {
    // Lock the key first, then the application. Reusing a key for a different ID also serializes.
    await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`application:confirm:${owner}:${key}`]);
    const { rows: [previous] } = await client.query<{ fingerprint: string; application_id: string }>(
      'select fingerprint, application_id from application_confirm_keys where owner_id = $1 and operation_key = $2', [owner, key],
    );
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new ApplicationError('key_conflict');
      return previous.application_id;
    }
    const row = await lockApplication(client, owner, id);
    if (row.version !== version) throw new ApplicationError('version_conflict');
    if (row.status === 'draft') {
      const { rows: [queued] } = await client.query<ApplicationRow>(
        `update job_applications set status = 'queued', confirmed_version = version, confirmed_by = owner_id,
         confirmed_at = clock_timestamp(), updated_at = clock_timestamp() where id = $1 returning *`, [id],
      );
      await client.query('insert into application_jobs (application_id) values ($1)', [id]);
      await recordEvent(client, queued!, 'confirmed');
    }
    await client.query(
      'insert into application_confirm_keys (owner_id, operation_key, fingerprint, application_id) values ($1,$2,$3,$4)',
      [owner, key, fingerprint, id],
    );
    return id;
  });
}

export async function cancel(db: Db, owner: string, id: string) {
  return transaction(db, async (client) => {
    const row = await lockApplication(client, owner, id);
    if (row.status === 'cancelled') return summary(row);
    if (row.status !== 'queued') throw new ApplicationError('state_conflict', row.status);
    const { rows: [cancelled] } = await client.query<ApplicationRow>(
      "update job_applications set status = 'cancelled', updated_at = clock_timestamp() where id = $1 returning *", [id],
    );
    await client.query("update application_jobs set run_at = 'infinity' where application_id = $1", [id]);
    await recordEvent(client, cancelled!, 'cancelled_by_user');
    return summary(cancelled!);
  });
}

export async function readApplication(db: Db, owner: string, id: string) {
  const { rows: [row] } = await db.query<ApplicationRow & { history: ApplicationEvent[] }>(
    `select a.*, coalesce((select jsonb_agg(
       jsonb_build_object('sequence', e.sequence::text, 'status', e.status, 'code', e.code, 'version', e.version, 'at', e.at)
       order by e.sequence) from application_events e where e.application_id = a.id), '[]'::jsonb) as history
     from job_applications a where a.owner_id = $1 and a.id = $2`, [owner, id],
  );
  if (row) return { ...summary(row), history: row.history };
}

export async function listApplications(db: Db, owner: string, limit: number, cursor: [string, string] | undefined) {
  const { rows } = await db.query<{
    id: string; status: Status; version: number; vacancy: Vacancy; created_at: string;
  }>(
    `select id, status, version, preview->'vacancy' as vacancy,
       to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_at
     from job_applications where owner_id = $1
       and ($2::timestamptz is null or (created_at, id) < ($2::timestamptz, $3::uuid))
     order by job_applications.created_at desc, id desc limit $4`,
    [owner, cursor?.[0] ?? null, cursor?.[1] ?? null, limit + 1],
  );
  const last = rows[limit - 1];
  return {
    items: rows.slice(0, limit).map(({ created_at, ...item }) => ({ ...item, createdAt: created_at })),
    nextCursor: rows.length > limit && last
      ? Buffer.from(JSON.stringify([last.created_at, last.id])).toString('base64url') : null,
  };
}
