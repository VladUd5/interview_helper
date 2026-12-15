import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { AuthenticatedAccount } from '../src/account-access.js';
import {
  AccountExportUnavailable, exportAccountData, exportMeetingData, exportPracticeData, requestAccountDeletion,
} from '../src/account-data.js';
import { runAccountDeletion, runAccountRetention } from '../src/account-data-deletion.js';
import { loadCommercialPolicy, setCommercialPolicy } from '../src/commercial-policy.js';
import type { Db } from '../src/db.js';
import { deleteDesktopHistory } from '../src/desktop-account.js';
import { ingestEvents } from '../src/events.js';
import { finishEvidenceReview } from '../src/evidence-review-jobs.js';
import { saveFile } from '../src/files.js';
import { finishPracticeJob } from '../src/practice-jobs.js';
import { commercialTestEnv } from './helpers/commercial.js';
import { insertUser, testDb } from './helpers/db.js';
import { request, utter } from './helpers/meetings.js';

const NOW = new Date('2026-12-16T10:00:00.000Z');
const OLD = new Date('2026-01-01T00:00:00.000Z');
const CONFIRM = { confirmation: 'DELETE', version: 1 };
let fixture: Awaited<ReturnType<typeof testDb>>;
let db: Db;
let dir: string;

beforeEach(async () => {
  fixture = await testDb();
  db = fixture.db;
  dir = await mkdtemp(join(tmpdir(), 'ghosttalk-data-'));
});

afterEach(async () => {
  await fixture?.drop();
  if (dir) await rm(dir, { recursive: true, force: true });
});

function commercial(dataDays = 90) {
  const policy = loadCommercialPolicy(commercialTestEnv({
    BILLING_ENABLED: 'false', DATA_RETENTION_DAYS: String(dataDays),
  }));
  setCommercialPolicy(db, policy);
  return policy;
}

async function owner(label: string, mode = 'beta', otp = NOW): Promise<AuthenticatedAccount> {
  const id = await insertUser(db, label);
  const email = `${label}@example.com`;
  const sessionId = randomUUID();
  await db.query('insert into allowed_emails(email) values($1)', [email]);
  await db.query(
    `insert into account_access(user_id,state,verified_at,created_at,updated_at)
     values($1,'active',$2,$2,$2)`, [id, NOW],
  );
  await db.query(
    `insert into account_sessions(id,user_id,mode,token_digest,created_at,expires_at,otp_authenticated_at)
     values($1,$2,$3,$4,$5,$6,$7)`,
    [sessionId, id, mode, randomBytes(32), otp, new Date(+NOW + 3_600_000), otp],
  );
  return { user: { id, email, role: 'user', createdAt: NOW.toISOString() }, sessionId };
}

async function meeting(user: AuthenticatedAccount, title: string, state: 'closed' | 'active' = 'closed') {
  const id = randomUUID();
  await db.query(
    `insert into meetings(id,user_id,title,state,started_at,last_event_at,ended_at)
     values($1,$2,$3,$4,$5,$5,$6)`, [id, user.user.id, title, state, OLD, state === 'closed' ? OLD : null],
  );
  return id;
}

async function practice(user: AuthenticatedAccount, state: 'completed' | 'active') {
  const goalId = randomUUID();
  const id = randomUUID();
  const turnId = randomUUID();
  await db.query(
    `insert into job_goals(id,user_id,title,language,stage) values($1,$2,'Цель','ru','technical')`,
    [goalId, user.user.id],
  );
  await db.query(
    `insert into practice_sessions(id,user_id,goal_id,goal_snapshot,stage,question_count,request_id,request_digest,
      model_key,model_provider,model_name,test_only,state,ended_at)
     values($1,$2,$3,'{}','technical',3,$4,$5,'fake','fake','fake',true,$6,$7)`,
    [id, user.user.id, goalId, randomUUID(), 'a'.repeat(64), state, state === 'completed' ? NOW : null],
  );
  await db.query(
    `insert into practice_turns(id,session_id,ordinal,state,question,topic) values($1,$2,1,'question_ready','Вопрос?','Тема')`,
    [turnId, id],
  );
  return { id, turnId };
}

it('exports all pages, completed owner records, stored documents and sanitized billing without plan access', async () => {
  const policy = commercial();
  const a = await owner('export-owner', 'commercial');
  const b = await owner('private-other', 'commercial');
  const completed = await meeting(a, 'Запись владельца');
  const other = await meeting(b, 'ЧУЖАЯ ЗАПИСЬ');
  const active = await meeting(a, 'Активная', 'active');
  const example = await practice(a, 'completed');
  const foreignPractice = await practice(b, 'completed');
  const activePractice = await practice(a, 'active');
  const all = Array.from({ length: 53 }, (_, i) => utter(completed, +OLD, `Текст записи ${i}`));
  const photo = { ...request(completed, 'ask'), fileKeys: ['hidden-storage-path'] };
  await ingestEvents(db, [...all, photo, utter(other, +OLD, 'ЧУЖОЙ ТЕКСТ')], OLD);
  await db.query(
    `insert into contexts(id,user_id,text,fields) values($1,$2,'Мой контекст','{"title":"Контекст","token":"SECRET-TOKEN"}')`,
    [randomUUID(), a.user.id],
  );
  await db.query(
    `insert into documents(id,user_id,name,format,digest,source) values($1,$2,'Заметки','txt','doc', $3)`,
    [randomUUID(), a.user.id, Buffer.from('мой файл')],
  );
  await db.query(
    'insert into commercial_plans values($1,true,1000,\'RUB\',30,1,1,1,1,1,1,1,$2)',
    ['start', ['fake']],
  );
  await db.query(
    `insert into billing_orders(id,user_id,plan_key,client_request_id,idempotency_key,amount_minor,currency,snapshot,
       merchant_account_id,return_url,status,provider_payment_id,confirmation_url,created_at,paid_at)
      values($1,$2,'start',$3,$4,1000,'RUB','{"raw":"SECRET-PROVIDER-PAYLOAD"}',$5,'https://SECRET-RETURN',
             'succeeded','SECRET-PROVIDER-ID','https://SECRET-CHECKOUT',$6,$6)`,
    [randomUUID(), a.user.id, randomUUID(), randomUUID(), policy.shopId || 'test-merchant', NOW],
  );

  const attachment = await exportAccountData(db, a, NOW);
  expect(attachment.filename).toBe('ghosttalk-account-v1.json');
  expect(attachment.body).not.toMatch(/SECRET|ЧУЖ|hidden-storage-path|token_digest|test-merchant/);
  const data = JSON.parse(attachment.body);
  expect(data).toMatchObject({ version: 1, scope: 'account' });
  expect(data.data.events).toHaveLength(54);
  expect(new Set(data.data.events.map((event: { id: string }) => event.id)).size).toBe(54);
  expect(data.data.documents[0]).toMatchObject({ name: 'Заметки', sourceBase64: Buffer.from('мой файл').toString('base64') });
  expect(data.data.billing[0]).toMatchObject({ planKey: 'start', amountMinor: 1000, currency: 'RUB', status: 'succeeded' });
  expect(JSON.parse((await exportMeetingData(db, a, completed, NOW)).body).data.events).toHaveLength(54);
  expect(JSON.parse((await exportPracticeData(db, a, example.id, NOW)).body).data.practiceSessions[0].testOnly).toBe(true);
  for (const id of [other, active, randomUUID()]) {
    await expect(exportMeetingData(db, a, id, NOW)).rejects.toMatchObject({ code: 'not_found' });
  }
  for (const id of [foreignPractice.id, activePractice.id]) {
    await expect(exportPracticeData(db, a, id, NOW)).rejects.toMatchObject({ code: 'not_found' });
  }
});

it('fails instead of silently truncating over-budget exports', async () => {
  const a = await owner('overflow');
  await db.query("insert into contexts(id,user_id,text) values($1,$2,repeat('x', 3200000))", [randomUUID(), a.user.id]);
  await expect(exportAccountData(db, a, NOW)).rejects.toBeInstanceOf(AccountExportUnavailable);
});

it('revokes sessions, removes active and queued content, resumes after failed file removal and cannot traverse links', async () => {
  const a = await owner('erase-me');
  const b = await owner('keep-me');
  const stale = await owner('old-otp', 'beta', new Date(+NOW - 11 * 60_000));
  const active = await meeting(a, 'Active', 'active');
  const history = await meeting(a, 'History before deletion');
  const closed = await meeting(a, 'Closed');
  const foreign = await meeting(b, 'Keep active', 'active');
  const p = await practice(a, 'active');
  const pJob = randomUUID();
  const practiceLease = randomUUID();
  const reviewLease = randomUUID();
  await db.query(
    `insert into practice_jobs(id,turn_id,kind,state,version,lease_token,lease_until)
     values($1,$2,'question','processing',1,$3,now()+interval '1 hour')`, [pJob, p.turnId, practiceLease],
  );
  await db.query(
    `insert into evidence_review_jobs(meeting_id,closed_at,input_revision,state,lease_token,lease_until)
     values($1,$2,0,'pending',$3,now()+interval '1 hour')`, [closed, OLD, reviewLease],
  );
  const photo = await saveFile(db, dir, { meetingId: active, mime: 'image/png', data: Buffer.from('erase') });
  const other = await saveFile(db, dir, { meetingId: foreign, mime: 'image/png', data: Buffer.from('keep') });
  await mkdir(join(dir, history, 'unexpected-directory'), { recursive: true });
  await deleteDesktopHistory(db, a.user.id, history);
  await symlink(join(dir, foreign), join(dir, closed), 'dir');

  await expect(requestAccountDeletion(db, a, { ...CONFIRM, extra: true }, NOW)).rejects.toMatchObject({ code: 'invalid' });
  await expect(requestAccountDeletion(db, stale, CONFIRM, NOW)).rejects.toMatchObject({ code: 'access_denied' });
  await expect(Promise.all([requestAccountDeletion(db, a, CONFIRM, NOW), requestAccountDeletion(db, a, CONFIRM, NOW)]))
    .resolves.toEqual([{ status: 'deleting' }, { status: 'deleting' }]);
  expect((await db.query("select 1 from account_sessions where user_id=$1 and revoked_at is null", [a.user.id])).rowCount).toBe(0);
  expect((await db.query('select 1 from account_deletion_jobs where owner_id=$1', [a.user.id])).rowCount).toBe(1);
  await expect(ingestEvents(db, [utter(active, +NOW, 'late')], NOW)).resolves.toEqual({ accepted: 0 });
  await expect(saveFile(db, dir, { meetingId: active, mime: 'image/png', data: Buffer.from('late') }))
    .rejects.toMatchObject({ code: 'not_found' });
  await expect(finishPracticeJob(db, { jobId: pJob, token: practiceLease, outcome: 'failed', error: 'provider_unavailable' }))
    .resolves.toEqual({ accepted: false });
  await expect(finishEvidenceReview(db, { meetingId: closed, token: reviewLease, outcome: 'failed' }))
    .resolves.toEqual({ accepted: false });
  await expect(db.query('insert into documents(id,user_id,name,format,digest) values ($1,$2,$3,$4,$5)',
    [randomUUID(), a.user.id, 'late', 'txt', 'late'])).rejects.toMatchObject({ code: '23503' });

  const next = new Date(+NOW + 1_000);
  await expect(runAccountDeletion(db, next, dir)).resolves.toBe('retry');
  expect((await db.query('select attempts from account_deletion_jobs where owner_id=$1', [a.user.id])).rows[0].attempts).toBe(1);
  await expect(runAccountDeletion(db, next, dir)).resolves.toBe('idle');
  await rm(join(dir, history, 'unexpected-directory'), { recursive: true });
  // A new invocation picks up persisted work and already-removed files.
  await expect(runAccountDeletion(db, new Date(+next + 5_000), dir)).resolves.toBe('deleted');
  expect((await db.query('select 1 from users where id=$1', [a.user.id])).rowCount).toBe(0);
  expect((await db.query('select 1 from account_deletion_jobs where owner_id is null and finished_at is not null')).rowCount).toBe(1);
  await expect(readFile(join(dir, photo.key))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(readFile(join(dir, other.key), 'utf8')).resolves.toBe('keep');
});

it('keeps beta and active records but applies approved text and media retention to closed commercial history', async () => {
  const beta = await owner('beta-record');
  const oldBeta = await meeting(beta, 'Beta old');
  await runAccountRetention(db, NOW, { filesDir: dir, mediaRetentionDays: 1 });
  expect((await db.query('select 1 from meetings where id=$1', [oldBeta])).rowCount).toBe(1);
  commercial(90);
  const a = await owner('retention-owner', 'commercial');
  const active = await meeting(a, 'Old active', 'active');
  const old = await meeting(a, 'Old closed');
  const recent = await meeting(a, 'Media only');
  const lastWeek = new Date(+NOW - 7 * 86_400_000);
  await db.query('update meetings set started_at=$2, last_event_at=$2, ended_at=$2 where id=$1', [recent, lastWeek]);
  const oldMedia = await saveFile(db, dir, { meetingId: recent, mime: 'image/png', data: Buffer.from('old media') });
  const activeMedia = await saveFile(db, dir, { meetingId: active, mime: 'image/png', data: Buffer.from('active media') });
  await runAccountRetention(db, NOW, { filesDir: dir, mediaRetentionDays: 1 });
  expect((await db.query('select id from meetings where id=any($1)', [[old, active, recent]])).rows.map(row => row.id))
    .toEqual(expect.arrayContaining([active, recent]));
  expect((await db.query('select 1 from meetings where id=$1', [old])).rowCount).toBe(0);
  await expect(readFile(join(dir, oldMedia.key))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(readFile(join(dir, activeMedia.key), 'utf8')).resolves.toBe('active media');
});

it('keeps only expiring fiscal details from settled payments and discards pending checkout credentials', async () => {
  commercial();
  const user = await owner('payment-owner', 'commercial');
  await db.query(
    "insert into commercial_plans values($1,true,1000,'RUB',30,1,1,1,1,1,1,1,$2)",
    ['start', ['fake']],
  );
  const paid = randomUUID();
  const pending = randomUUID();
  await db.query(
    `insert into billing_orders(id,user_id,plan_key,client_request_id,idempotency_key,amount_minor,currency,snapshot,
       merchant_account_id,return_url,status,provider_payment_id,confirmation_url,created_at,paid_at)
      values($1,$2,'start',$3,$4,1000,'RUB','{"private":"checkout-original"}','merchant','https://return',
             'refunded','fiscal-ref','https://checkout',$5,$5),
            ($6,$2,'start',$7,$8,1000,'RUB','{}','merchant','https://return','pending','pending-ref','https://checkout',$5,null)`,
    [paid, user.user.id, randomUUID(), randomUUID(), NOW, pending, randomUUID(), randomUUID()],
  );
  await db.query(
    'insert into billing_refunds(provider_refund_id,order_id,amount_minor) values($1,$2,200)',
    ['private-provider-refund', paid],
  );
  await requestAccountDeletion(db, user, CONFIRM, NOW);
  await expect(runAccountDeletion(db, new Date(+NOW + 1_000), dir)).resolves.toBe('deleted');
  expect((await db.query('select * from billing_orders where id=any($1)', [[paid, pending]])).rowCount).toBe(0);
  const { rows } = await db.query('select * from erased_account_payments');
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    processor_reference: 'fiscal-ref', amount_minor: '1000', refunded_minor: '200', currency: 'RUB', paid_at: NOW,
  });
  expect(JSON.stringify(rows)).not.toContain(user.user.id);
  expect(JSON.stringify(rows)).not.toMatch(/checkout|return|merchant|pending-ref|private-provider-refund/);
  await runAccountRetention(db, new Date(+NOW + 366 * 86_400_000), { filesDir: dir });
  expect((await db.query('select 1 from erased_account_payments')).rowCount).toBe(0);
});
