import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../src/db.js';
import { allowEmail, requestCode } from '../src/auth/codes.js';
import { parseCatalog, syncCatalog } from '../src/catalog.js';
import { listDocuments, uploadDocument } from '../src/documents.js';
import { openMeeting } from '../src/meetings.js';
import { runCleanup, runSilenceClose, startJobs } from '../src/jobs.js';
import { insertContext, insertUser, testDb } from './helpers/db.js';
import { captureLog } from './helpers/log.js';
import { T0 as t0, row } from './helpers/meetings.js';

const plus = (s: number): Date => new Date(t0.getTime() + s * 1000);
let db: Db; let drop: () => Promise<void>; let userId: string; let n = 0;
beforeAll(async () => {
  ({ db, drop } = await testDb());
  await syncCatalog(db, parseCatalog(readFileSync('config/catalog.dev.yaml', 'utf8')));
});
afterAll(async () => { await drop(); });
beforeEach(async () => {
  await db.query('delete from login_codes'); await db.query('delete from meeting_events'); await db.query('delete from meetings');
  await db.query('delete from documents'); await db.query('delete from contexts'); await db.query('delete from users');
  const label = `u${++n}`;
  userId = await insertUser(db, label); await insertContext(db, label);
  await allowEmail(db, `${label}@example.com`);
});
afterEach(() => { vi.useRealTimers(); });

describe('jobs', () => {
  it('чистка удаляет только истёкшие коды', async () => {
    await allowEmail(db, 'a@b.c'); await allowEmail(db, 'd@e.f');
    await requestCode(db, 'a@b.c', t0); await requestCode(db, 'd@e.f', plus(500));
    expect(await runCleanup(db, plus(601))).toBe(1);
  });

  it('молчание: встреча без событий 2 часа закрывается с причиной silence', async () => {
    const m = await openMeeting(db, { userId, title: 'a', now: t0 });
    expect(await runSilenceClose(db, plus(7199))).toBe(0);
    expect(await runSilenceClose(db, plus(7201))).toBe(1);
    expect(await row(db, m.meetingId)).toMatchObject({ state: 'closed', close_reason: 'silence' });
  });

  it('фоновая задача индексирует загруженный документ', async () => {
    const doc = await uploadDocument(db, userId, { name: 'fixture.txt', format: 'txt', bytes: Buffer.from('fixture') });
    expect(doc.state).toBe('pending');
    const jobs = startJobs({ db, log: captureLog([]) });
    try {
      await vi.waitFor(async () => expect(await listDocuments(db, userId)).toMatchObject([{ id: doc.id, state: 'ready' }]),
        { timeout: 3_000 });
    } finally {
      await jobs.stop();
    }
  });

  it('сбой одной задачи не останавливает планировщик', async () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    const log = captureLog(lines);
    const query = vi.fn().mockRejectedValue(new Error('boom secret-user-text'));
    const brokenDb = { query, connect: query } as unknown as Db;
    const jobs = startJobs({ db: brokenDb, log });
    await vi.advanceTimersByTimeAsync(11 * 60 * 1000);
    const errors = lines.map((l) => JSON.parse(l) as { level: number; job?: string }).filter((l) => l.level === 50);
    expect(errors.length).toBeGreaterThan(0);
    expect(new Set(errors.map((e) => e.job))).toEqual(new Set(['cleanup', 'silence', 'medians', 'documents', 'account-deletion']));
    expect(lines.join('')).not.toContain('secret-user-text');
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    const count = (job: string): number =>
      lines.map((l) => JSON.parse(l) as { level: number; job?: string }).filter((l) => l.level === 50 && l.job === job).length;
    expect({ cleanup: count('cleanup'), silence: count('silence'), medians: count('medians') })
      .toEqual({ cleanup: 2, silence: 4, medians: 2 });
    await jobs.stop();
  });

  it('прогон не накладывается на предыдущий, пока тот не закончен', async () => {
    vi.useFakeTimers();
    const query = vi.fn(() => new Promise<never>(() => undefined));
    const jobs = startJobs({ db: { query, connect: query } as unknown as Db, log: captureLog([]) });
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(query.mock.calls.length).toBeLessThanOrEqual(5);
    void jobs.stop();
  });
});
