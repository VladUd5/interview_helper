import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { disallowEmail, requestCode } from '../src/auth/codes.js';
import { FIXED_CODE, startCoreApp } from './helpers/app.js';
import { captureLog } from './helpers/log.js';

const prefix = '/cabinet/api/applications';
const alice = 'application-alice@example.test';
const bob = 'application-bob@example.test';
const csrf = { 'x-cabinet-request': '1' };
let core: Awaited<ReturnType<typeof startCoreApp>>;
let lines: string[];
beforeEach(async () => {
  lines = [];
  core = await startCoreApp({ log: captureLog(lines) });
});
afterEach(async () => core?.stop());

async function login(address: string) {
  await core.allow(address);
  await requestCode(core.db, address, new Date(), FIXED_CODE);
  const response = await core.app.inject({
    method: 'POST', url: '/cabinet/api/auth/confirm', headers: csrf, payload: { email: address, code: FIXED_CODE },
  });
  expect(response.statusCode).toBe(200);
  return String(response.headers['set-cookie']).split(';')[0]!;
}

function request(cookie: string | undefined, path = '', method: 'GET' | 'POST' | 'PATCH' = 'GET', payload?: object,
  headers = csrf as Record<string, string>) {
  return core.app.inject({
    method, url: prefix + path, headers: { ...headers, ...(cookie ? { cookie } : {}) }, ...(payload ? { payload } : {}),
  });
}

async function draftData(cookie: string) {
  const { accounts: [account] } = (await request(cookie, '/accounts')).json();
  const { resumes: [resume] } = (await request(cookie, '/accounts/' + account.id + '/resumes')).json();
  return { accountId: account.id, vacancyId: 'demo-engineer', resumeId: resume.id, letter: 'PRIVATE_TEST_LETTER <script>' };
}

it('enforces live session, same-origin writes and owner isolation across every resource', async () => {
  expect((await request(undefined, '/accounts')).statusCode).toBe(401);
  const [a, b] = await Promise.all([login(alice), login(bob)]);
  const input = await draftData(a);
  const theirs = await draftData(b);
  expect((await request(a, '/accounts/' + input.accountId + '/vacancies?q=' + encodeURIComponent('инженер'))).json().vacancies).toHaveLength(1);
  for (const resource of ['resumes', 'vacancies']) {
    expect((await request(b, '/accounts/' + input.accountId + '/' + resource)).statusCode).toBe(404);
  }
  expect((await request(b, '/drafts', 'POST', input)).statusCode).toBe(404);
  expect((await request(b, '/drafts', 'POST', { ...theirs, resumeId: input.resumeId })).statusCode).toBe(404);
  expect((await request(a, '/drafts', 'POST', input, {})).statusCode).toBe(403);
  expect((await request(a, '/drafts', 'POST', input, { ...csrf, 'sec-fetch-site': 'cross-site' })).statusCode).toBe(403);
  expect((await request(a, '/drafts', 'POST', { ...input, ownerId: randomUUID() })).statusCode).toBe(400);
  const created = await request(a, '/drafts', 'POST', input);
  expect(created.statusCode).toBe(201);
  expect(created.headers['cache-control']).toBe('no-store');
  const path = '/' + created.json().id;
  expect((await request(b)).json()).toEqual({ items: [], nextCursor: null });
  for (const response of [
    await request(b, path), await request(b, path, 'PATCH', { version: 1, resumeId: theirs.resumeId, letter: 'x' }),
    await request(b, path + '/confirm', 'POST', { version: 1 }, { ...csrf, 'idempotency-key': 'b-confirm' }),
    await request(b, path + '/cancel', 'POST'),
  ]) expect(response.statusCode).toBe(404);
  expect((await request(a, '/' + randomUUID())).json()).toEqual((await request(b, path)).json());
  await disallowEmail(core.db, alice);
  expect((await request(a, path)).statusCode).toBe(401);
  expect(lines.join('')).not.toMatch(/PRIVATE_TEST_LETTER|application-alice@example|cabinet_session=/);
});

it('rejects stale preview, queues concurrent confirmations once and replays the original status link', async () => {
  const cookie = await login(alice);
  const input = await draftData(cookie);
  const created = await request(cookie, '/drafts', 'POST', input);
  const path = '/' + created.json().id;
  const edited = await request(cookie, path, 'PATCH', { version: 1, resumeId: input.resumeId, letter: 'новая версия' });
  expect(edited.json()).toMatchObject({ version: 2, preview: { letter: 'новая версия' } });
  const dupe = await request(cookie, '/drafts', 'POST', input);
  expect(dupe.statusCode).toBe(200);
  expect(dupe.json()).toEqual(edited.json());
  const confirm = (version: number, key: string) => request(cookie, path + '/confirm', 'POST', { version }, { ...csrf, 'idempotency-key': key });
  expect((await confirm(1, 'old')).json()).toMatchObject({ error: 'version_conflict' });
  const both = await Promise.all([confirm(2, 'first'), confirm(2, 'second')]);
  for (const response of both) {
    expect(response.statusCode).toBe(202);
    expect(response.headers.location).toBe(prefix + path);
  }
  expect((await core.db.query('select 1 from application_jobs')).rowCount).toBe(1);
  expect((await request(cookie, path + '/cancel', 'POST')).json().status).toBe('cancelled');
  expect((await request(cookie, path + '/cancel', 'POST')).statusCode).toBe(200);
  expect((await confirm(2, 'first')).json()).toEqual(both[0]!.json());
  expect((await confirm(1, 'first')).json()).toMatchObject({ error: 'key_conflict' });
  expect((await request(cookie, path)).json().history.map((e: { status: string }) => e.status))
    .toEqual(['draft', 'draft', 'queued', 'cancelled']);
});

it('paginates by precise creation time and does not expose letters or receipts in the list', async () => {
  const cookie = await login(alice);
  const input = await draftData(cookie);
  const first = (await request(cookie, '/drafts', 'POST', input)).json();
  const second = (await request(cookie, '/drafts', 'POST', { ...input, vacancyId: 'demo-analyst' })).json();
  await core.db.query("update job_applications set created_at = '2026-11-18 12:00:00.123456+00' where id = $1", [first.id]);
  await core.db.query("update job_applications set created_at = '2026-11-18 12:00:00.123457+00' where id = $1", [second.id]);
  const page = (await request(cookie, '?limit=1')).json();
  expect(page.items.map((item: { id: string }) => item.id)).toEqual([second.id]);
  expect(page.items[0]).not.toHaveProperty('preview');
  expect(page.items[0]).not.toHaveProperty('receipt');
  const next = (await request(cookie, '?limit=1&cursor=' + page.nextCursor)).json();
  expect(next.items.map((item: { id: string }) => item.id)).toEqual([first.id]);
  expect(next.nextCursor).toBeNull();
  expect((await request(cookie, '?cursor=invalid')).statusCode).toBe(400);
});
