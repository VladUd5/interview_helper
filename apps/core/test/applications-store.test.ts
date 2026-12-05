import { afterEach, beforeEach, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { cancel, confirm, createDraft, editDraft, listAccounts, readAccount, readApplication } from '../src/applications/store.js';
import { insertUser, testDb } from './helpers/db.js';

let fixture: Awaited<ReturnType<typeof testDb>>;
beforeEach(async () => { fixture = await testDb(); });
afterEach(async () => fixture?.drop());

async function demoAccount(db: Awaited<ReturnType<typeof testDb>>['db'], owner: string) {
  return readAccount(db, owner, (await listAccounts(db, owner))[0]!.id);
}

async function setup() {
  const { db } = fixture;
  const owner = await insertUser(db, 'owner');
  const other = await insertUser(db, 'other');
  const account = await demoAccount(db, owner);
  const vacancy = { id: 'demo', title: 'Инженер', employer: 'Тест' };
  const input = { accountId: account.id, resumeId: account.resumes[0]!.id, vacancy, letter: 'письмо' };
  return { db, owner, other, account, input };
}

it('deduplicates concurrent creation without overwriting the snapshot', async () => {
  const { db, owner, input } = await setup();
  const both = await Promise.all([
    createDraft(db, owner, input),
    createDraft(db, owner, { ...input, letter: 'другое письмо' }),
  ]);
  expect(both.filter((item) => item.created)).toHaveLength(1);
  expect(both[0]?.application).toEqual(both[1]?.application);
});

it('prevents cross-owner reads, writes and references even at the database boundary', async () => {
  const { db, owner, other, input } = await setup();
  const stranger = await demoAccount(db, other);
  const { application } = await createDraft(db, owner, input);
  await expect(readApplication(db, other, application.id)).resolves.toBeUndefined();
  await expect(createDraft(db, other, input)).rejects.toMatchObject({ code: 'not_found' });
  await expect(editDraft(db, owner, application.id, 1, stranger.resumes[0]!.id, 'x')).rejects.toMatchObject({ code: 'not_found' });
  await expect(db.query('update job_applications set owner_id = $1 where id = $2', [other, application.id]))
    .rejects.toMatchObject({ code: '23503' });
});

it('atomically fixes one version and one job across concurrent confirmations', async () => {
  const { db, owner, input } = await setup();
  const { application: { id } } = await createDraft(db, owner, input);
  await editDraft(db, owner, id, 1, input.resumeId, 'версия 2');
  await expect(confirm(db, owner, id, 1, 'old-key')).rejects.toMatchObject({ code: 'version_conflict' });
  await Promise.all([confirm(db, owner, id, 2, 'key-a'), confirm(db, owner, id, 2, 'key-b')]);
  await expect(confirm(db, owner, id, 1, 'key-a')).rejects.toMatchObject({ code: 'key_conflict' });
  await expect(confirm(db, owner, randomUUID(), 2, 'key-b')).rejects.toMatchObject({ code: 'key_conflict' });
  expect((await db.query('select 1 from application_jobs')).rowCount).toBe(1);
  await expect(editDraft(db, owner, id, 2, input.resumeId, 'x')).rejects.toMatchObject({ code: 'state_conflict' });
  await cancel(db, owner, id);
  await expect(confirm(db, owner, id, 2, 'key-a')).resolves.toBe(id);
  const result = await readApplication(db, owner, id);
  expect(result?.history.map((e) => e.status)).toEqual(['draft', 'draft', 'queued', 'cancelled']);
  expect(result?.preview.letter).toBe('версия 2');
});

it('rolls back the confirmation and idempotency key when enqueue fails', async () => {
  const { db, owner, input } = await setup();
  const { application: { id } } = await createDraft(db, owner, input);
  await db.query('alter table application_jobs add constraint test_enqueue_failure check (false)');
  await expect(confirm(db, owner, id, 1, 'retry-key')).rejects.toMatchObject({ code: '23514' });
  expect((await db.query('select 1 from application_confirm_keys')).rowCount).toBe(0);
  expect((await readApplication(db, owner, id))?.history.map((e) => e.status)).toEqual(['draft']);
  await db.query('alter table application_jobs drop constraint test_enqueue_failure');
  await expect(confirm(db, owner, id, 1, 'retry-key')).resolves.toBe(id);
});

it('keeps the dedup key and approved snapshot when an account is disconnected', async () => {
  const { db, owner, account, input } = await setup();
  const { application: { id } } = await createDraft(db, owner, input);
  await confirm(db, owner, id, 1, 'key');
  await expect(db.query("update application_accounts set external_id = 'other' where id = $1", [account.id]))
    .rejects.toMatchObject({ code: '23514' });
  await expect(db.query('delete from application_accounts where id = $1', [account.id]))
    .rejects.toMatchObject({ code: '23503' });
  await expect(db.query('delete from application_resumes where id = $1', [input.resumeId]))
    .rejects.toMatchObject({ code: '23503' });
  await expect(db.query("update job_applications set preview = '{}'::jsonb where id = $1", [id]))
    .rejects.toMatchObject({ code: '23514' });
  await db.query('update application_accounts set enabled = false where id = $1', [account.id]);
  await db.query('update application_accounts set enabled = true where id = $1', [account.id]);
  expect(await createDraft(db, owner, input)).toMatchObject({ created: false, application: { id } });
});
