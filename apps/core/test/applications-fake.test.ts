import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { applicationBarrier } from './helpers/application-barrier.js';
import { demoVacancy, searchDemoVacancies } from '../src/applications/adapters/catalog.js';
import { fakePlatform } from '../src/applications/adapters/fake.js';
import type { Dispatch } from '../src/applications/adapters/platform.js';
import { testDb } from './helpers/db.js';

let fixture: Awaited<ReturnType<typeof testDb>>;
beforeEach(async () => { fixture = await testDb(); });
afterEach(async () => fixture?.drop());

function request(vacancyId: string): Dispatch {
  return {
    operationId: randomUUID(), externalAccountId: 'demo-owner',
    preview: {
      platform: 'fake', account: { id: randomUUID(), title: 'Demo' }, vacancy: demoVacancy(vacancyId)!,
      resume: { id: randomUUID(), title: 'Demo', version: 1 }, letter: 'not stored in the platform journal',
    },
  };
}

it('searches a fixed, case-insensitive local catalog', () => {
  expect(searchDemoVacancies('ИНЖЕНЕР').map((v) => v.id)).toEqual(['demo-engineer']);
  expect(demoVacancy('https://example.test')).toBeUndefined();
});

it('returns typed rejection and safe retry without accepting anything', async () => {
  const adapter = fakePlatform(fixture.db);
  const signal = new AbortController().signal;
  expect(await adapter.submit(request('demo-rejected'), signal)).toEqual({ kind: 'rejected' });
  expect(await adapter.submit(request('demo-retry'), signal)).toEqual({ kind: 'not_sent' });
  expect((await fixture.db.query('select 1 from fake_application_receipts')).rowCount).toBe(0);
});

it('persists acceptance before releasing the barrier and reconciles only the same operation/account', async () => {
  const submission = request('demo-lost-receipt');
  const entered = applicationBarrier();
  const release = applicationBarrier();
  const signal = new AbortController().signal;
  const adapter = fakePlatform(fixture.db, async () => {
    entered.resolve();
    await release.promise;
  });
  const outcome = adapter.submit(submission, signal);
  try {
    await Promise.race([entered.promise, outcome.then(() => { throw new Error('Adapter skipped the acceptance barrier'); })]);
    expect((await fixture.db.query('select 1 from fake_application_receipts')).rowCount).toBe(1);
    const restarted = fakePlatform(fixture.db);
    expect(await restarted.reconcile({ ...submission, externalAccountId: 'another-account' }, signal)).toBeUndefined();
    expect(await restarted.reconcile({ ...submission, operationId: randomUUID() }, signal)).toBeUndefined();
    expect(await restarted.reconcile(submission, signal)).toMatchObject({
      operationId: submission.operationId, externalAccountId: submission.externalAccountId, receipt: /^TEST-/,
    });
  } finally {
    release.resolve();
    await outcome;
  }
  await expect(outcome).resolves.toEqual({ kind: 'unknown' });
});
