import { once } from 'node:events';
import { createConnection, createServer, type Socket } from 'node:net';
import { fork } from 'node:child_process';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { applicationBarrier } from './helpers/application-barrier.js';
import { allowEmail, disallowEmail } from '../src/auth/codes.js';
import { demoVacancy } from '../src/applications/adapters/catalog.js';
import { fakePlatform } from '../src/applications/adapters/fake.js';
import type { Platform } from '../src/applications/adapters/platform.js';
import { cancel, confirm, createDraft, listAccounts, readAccount, readApplication } from '../src/applications/store.js';
import { createApplicationWorkerDb, processApplication, runApplicationWorker } from '../src/applications/worker.js';
import { applicationWorkerPolicy } from '../src/config.js';
import { insertUser, TEST_URL, testDb } from './helpers/db.js';

const policy = { ...applicationWorkerPolicy, pollMs: 5, retryBaseMs: 0, reconcileDelayMs: 0 };
const email = 'worker@example.com';
let fixture: Awaited<ReturnType<typeof testDb>>;
beforeEach(async () => { fixture = await testDb(); });
afterEach(async () => fixture?.drop());

async function setup(vacancyId = 'demo-engineer') {
  const { db } = fixture;
  const owner = await insertUser(db, 'worker');
  await allowEmail(db, email);
  const account = await readAccount(db, owner, (await listAccounts(db, owner))[0]!.id);
  const { application: { id } } = await createDraft(db, owner, {
    accountId: account.id, resumeId: account.resumes[0]!.id, vacancy: demoVacancy(vacancyId)!, letter: 'Test',
  });
  await confirm(db, owner, id, 1, 'confirm-test');
  return { db, id, owner, account, app: () => readApplication(db, owner, id) };
}

it('lets only one worker submit and refuses cancellation after a claim', async () => {
  const { db, id, owner, app } = await setup();
  const accepted = applicationBarrier();
  const release = applicationBarrier();
  const adapter = fakePlatform(db, async () => { accepted.resolve(); await release.promise; });
  const first = processApplication(db, adapter, policy);
  try {
    await Promise.race([accepted.promise, first.then(() => { throw new Error('Claim did not reach fake'); })]);
    await expect(cancel(db, owner, id)).rejects.toMatchObject({ code: 'state_conflict', status: 'dispatching' });
    await expect(processApplication(db, fakePlatform(db), policy)).resolves.toBe(false);
  } finally {
    release.resolve();
    await first;
  }
  expect(await app()).toMatchObject({ status: 'submitted', receipt: /^TEST-/ });
  expect((await db.query('select stage from application_attempts')).rows).toEqual([{ stage: 'submit' }]);
});

it('serializes cancellation and claiming without a receipt on the cancelled branch', async () => {
  const { db, id, owner, app } = await setup();
  const outcomes = await Promise.allSettled([cancel(db, owner, id), processApplication(db, fakePlatform(db), policy)]);
  expect(outcomes[1]?.status).toBe('fulfilled');
  const result = await app();
  expect(result?.status).toBe(outcomes[0]?.status === 'fulfilled' ? 'cancelled' : 'submitted');
  const count = (await db.query('select 1 from fake_application_receipts')).rowCount;
  expect(count).toBe(result?.status === 'cancelled' ? 0 : 1);
});

it.each(['revoke', 'disable-account', 'disable-platform'] as const)('rechecks access and switches before capture: %s', async (scenario) => {
  const { db, account, app } = await setup();
  if (scenario === 'revoke') await disallowEmail(db, email);
  if (scenario === 'disable-account') await db.query('update application_accounts set enabled = false where id = $1', [account.id]);
  if (scenario === 'disable-platform') await db.query("update application_settings set enabled = false where platform = 'fake'");
  await processApplication(db, fakePlatform(db), policy);
  expect((await app())?.status).toBe(scenario === 'disable-platform' ? 'queued' : 'cancelled');
  expect((await db.query('select 1 from application_attempts')).rowCount).toBe(0);
  expect((await db.query('select 1 from fake_application_receipts')).rowCount).toBe(0);
});

it.each([['demo-rejected', 'rejected', 1], ['demo-retry', 'failed', 3]] as const)(
  'handles deterministic outcomes for %s with a bounded submit budget', async (vacancy, status, attempts) => {
    const { db, app } = await setup(vacancy);
    let clock = 0;
    while (await processApplication(db, fakePlatform(db), policy)) {
      if (++clock > attempts) throw new Error('Exceeded the submit budget');
    }
    expect((await app())?.status).toBe(status);
    expect((await db.query("select 1 from application_attempts where stage = 'submit'")).rowCount).toBe(attempts);
    expect((await db.query('select 1 from fake_application_receipts')).rowCount).toBe(0);
  },
);

it('exposes an unknown outcome before a read-only reconciliation of a lost receipt', async () => {
  const { db, app } = await setup('demo-lost-receipt');
  await processApplication(db, fakePlatform(db), policy);
  expect(await app()).toMatchObject({ status: 'unknown', receipt: null });
  await processApplication(db, fakePlatform(db), policy);
  expect(await app()).toMatchObject({ status: 'submitted', receipt: /^TEST-/ });
  expect((await db.query('select stage from application_attempts order by generation')).rows)
    .toEqual([{ stage: 'submit' }, { stage: 'reconcile' }]);
  expect((await db.query('select 1 from fake_application_receipts')).rowCount).toBe(1);
});

it.each(['before_acceptance', 'after_acceptance'] as const)('recovers from a killed worker: %s', async (phase) => {
  const { db, id, app } = await setup();
  const schema = (await db.query<{ schema: string }>('select current_schema() as schema')).rows[0]!.schema;
  const child = fork(new URL('./helpers/application-crash-worker.ts', import.meta.url), [schema, phase], {
    env: { ...process.env, TEST_DATABASE_URL: TEST_URL },
    execArgv: ['--conditions=development', '--import', 'tsx'],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = once(child, 'exit');
  try {
    const [message] = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(8_000) }),
      exited.then(() => { throw new Error('Worker exited before reaching the crash barrier'); }),
    ]);
    expect(message).toBe('barrier');
    expect((await app())?.status).toBe('dispatching');
  } finally {
    child.kill('SIGKILL');
    const [, signal] = await exited;
    expect(signal).toBe('SIGKILL');
  }
  // Advance the lease without depending on wall-clock scheduling.
  await db.query("update application_jobs set lease_until = now() - interval '1 second', run_at = now() - interval '1 second' where application_id = $1", [id]);
  const restarted = fakePlatform(db);
  expect(await processApplication(db, restarted, policy)).toBe(true);
  expect((await app())?.status).toBe('unknown');
  for (let i = 0; i < policy.maxReconciliations; i++) await processApplication(db, restarted, policy);
  const found = phase === 'after_acceptance';
  expect(await app()).toMatchObject({ status: found ? 'submitted' : 'unknown', receipt: found ? /^TEST-/ : null });
  expect((await db.query("select 1 from application_attempts where stage = 'submit'")).rowCount).toBe(1);
  expect((await db.query('select 1 from fake_application_receipts')).rowCount).toBe(found ? 1 : 0);
  await expect(processApplication(db, restarted, policy)).resolves.toBe(false);
});

it('fences a late response after lease expiry, even if it claims acceptance', async () => {
  const { db, id, app } = await setup();
  const entered = applicationBarrier();
  const release = applicationBarrier();
  const real = fakePlatform(db);
  const late: Platform = {
    async submit(operation) {
      entered.resolve();
      await release.promise;
      return { kind: 'accepted', acceptance: { ...operation, receipt: 'TEST-00000000-0000-4000-8000-000000000001' } };
    },
  };
  const stale = processApplication(db, late, policy);
  try {
    await Promise.race([entered.promise, stale.then(() => { throw new Error('Worker did not claim'); })]);
    await db.query("update application_jobs set lease_until = now() - interval '1 second', run_at = now() - interval '1 second' where application_id = $1", [id]);
    await processApplication(db, real, policy);
    await processApplication(db, real, policy);
  } finally {
    release.resolve();
    await stale;
  }
  expect(await app()).toMatchObject({ status: 'unknown', receipt: null });
  expect((await db.query("select code from application_attempts where stage = 'submit'")).rows)
    .toEqual([{ code: 'lease_expired' }]);
});

it('stops capture on shutdown and bounds a hung adapter call', async () => {
  const { db, app } = await setup();
  const stop = new AbortController();
  let claims = 0;
  const adapter: Platform = {
    async submit(_operation, signal) {
      claims++;
      stop.abort();
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      return { kind: 'not_sent' };
    },
  };
  await runApplicationWorker(db, adapter, stop.signal, { ...policy, callTimeoutMs: 50 }, () => {
    throw new Error('Worker loop fault');
  });
  expect(claims).toBe(1);
  expect(await app()).toMatchObject({ status: 'unknown', receipt: null });
});

it('exits and discards its pool connection if PostgreSQL stops delivering replies', async () => {
  const address = new URL(TEST_URL);
  const sockets = new Set<Socket>();
  let dropReplies = false;
  const stop = new AbortController();
  const relay = createServer((client) => {
    const backend = createConnection(Number(address.port || '5432'), address.hostname);
    sockets.add(backend);
    sockets.add(client);
    client.pipe(backend);
    backend.on('data', (chunk) => {
      if (dropReplies) stop.abort();
      else client.write(chunk);
    });
    client.on('error', () => backend.destroy());
    backend.on('error', () => client.destroy());
    client.on('close', () => { sockets.delete(client); backend.destroy(); });
    backend.on('close', () => { sockets.delete(backend); client.destroy(); });
  });
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const relayAddress = relay.address();
  if (!relayAddress || typeof relayAddress === 'string') throw new Error('Local relay did not bind');
  const schema = (await fixture.db.query<{ schema: string }>('select current_schema() as schema')).rows[0]!.schema;
  const url = new URL(address);
  url.hostname = '127.0.0.1';
  url.port = String(relayAddress.port);
  url.searchParams.set('options', '-c search_path=' + schema);
  const short = { ...policy, dbTimeoutMs: 500, callTimeoutMs: 50 };
  const pool = createApplicationWorkerDb(url.href, short, () => {});
  try {
    await pool.query('select 1');
    dropReplies = true;
    await runApplicationWorker(pool, fakePlatform(pool), stop.signal, short, () => {});
    expect(stop.signal.aborted).toBe(true);
    expect(pool.totalCount).toBe(0);
  } finally {
    for (const socket of sockets) socket.destroy();
    relay.close();
    await pool.end();
  }
});
