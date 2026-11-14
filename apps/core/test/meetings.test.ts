import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db.js';
import { allowEmail, disallowEmail } from '../src/auth/codes.js';
import { parseCatalog, syncCatalog } from '../src/catalog.js';
import { closeMeeting, closeSilent, listActive, openMeeting, resumeMeeting } from '../src/meetings.js';
import { ingestEvents } from '../src/events.js';
import { insertContext, insertUser, testDb } from './helpers/db.js';
import { T0 as t0, alive, newId, row } from './helpers/meetings.js';

const plus = (s: number): Date => new Date(t0.getTime() + s * 1000);
let db: Db; let drop: () => Promise<void>; let userId: string; let email: string; let n = 0;
beforeAll(async () => {
  ({ db, drop } = await testDb());
  await syncCatalog(db, parseCatalog(readFileSync('config/catalog.dev.yaml', 'utf8')));
});
afterAll(async () => { await drop(); });
beforeEach(async () => {
  await db.query('delete from files'); await db.query('delete from meeting_events'); await db.query('delete from meetings');
  await db.query('delete from contexts'); await db.query('delete from users');
  const label = `u${++n}`;
  userId = await insertUser(db, label); await insertContext(db, label);
  email = `${label}@example.com`; await allowEmail(db, email);
});

describe('meetings', () => {
  it('сбой при сборке снимка откатывает открытие, прежняя встреча остаётся активной', async () => {
    const a = await openMeeting(db, { userId, title: 'a', now: t0 });
    const saved = (await db.query('select name, model_key from app_defaults')).rows;
    await db.query('delete from app_defaults');
    try {
      await expect(openMeeting(db, { userId, title: 'b', now: plus(60) })).rejects.toThrow();
    } finally {
      for (const d of saved) await db.query('insert into app_defaults (name, model_key) values ($1, $2)', [d.name, d.model_key]);
    }
    expect((await listActive(db)).map((m) => m.id)).toEqual([a.meetingId]);
    expect(await row(db, a.meetingId)).toMatchObject({ state: 'active' });
  });
  it('вторая встреча закрывает первую с причиной user', async () => {
    const a = await openMeeting(db, { userId, title: 'a', now: t0 });
    const b = await openMeeting(db, { userId, title: 'b', now: plus(60) });
    expect(await row(db, a.meetingId)).toMatchObject({ state: 'closed', close_reason: 'user' });
    expect((await listActive(db)).map((m) => m.id)).toEqual([b.meetingId]);
  });
  it('исключённый из списка не может открыть встречу', async () => {
    await disallowEmail(db, email);
    await expect(openMeeting(db, { userId, title: 'a', now: t0 })).rejects.toMatchObject({ code: 'access_denied' });
  });
  it('закрытая по молчанию продолжается, закрытая пользователем — нет', async () => {
    const a = await openMeeting(db, { userId, title: 'a', now: t0 });
    expect(await closeSilent(db, plus(2 * 3600 + 1), 2 * 3600 * 1000)).toBe(1);
    expect((await resumeMeeting(db, a.meetingId, plus(7300))).snapshot.meetingId).toBe(a.meetingId);
    expect(await row(db, a.meetingId)).toMatchObject({ state: 'active', close_reason: null });
    await closeMeeting(db, a.meetingId, 'user', plus(7400));
    await expect(resumeMeeting(db, a.meetingId, plus(7500))).rejects.toMatchObject({ code: 'not_resumable' });
    await expect(resumeMeeting(db, newId(), t0)).rejects.toMatchObject({ code: 'not_resumable' });
  });
  it('отметка «встреча жива» не даёт закрыть по молчанию', async () => {
    const a = await openMeeting(db, { userId, title: 'a', now: t0 });
    await ingestEvents(db, [alive(a.meetingId, plus(7000).getTime())], plus(7000));
    expect(await closeSilent(db, plus(7300), 2 * 3600 * 1000)).toBe(0);
  });
  it('повторное закрытие безвредно и не меняет причину', async () => {
    const a = await openMeeting(db, { userId, title: 'a', now: t0 });
    await closeMeeting(db, a.meetingId, 'node', plus(1));
    await closeMeeting(db, a.meetingId, 'user', plus(2));
    expect(await row(db, a.meetingId)).toMatchObject({ close_reason: 'node' });
  });
  it('одновременные открытия оставляют одну активную встречу', async () => {
    await Promise.all([1, 2, 3].map((i) => openMeeting(db, { userId, title: `m${i}`, now: plus(i) })));
    expect(await listActive(db)).toHaveLength(1);
  });
  it('одновременные продолжение и закрытие пользователем оставляют встречу в согласованном состоянии', async () => {
    const a = await openMeeting(db, { userId, title: 'a', now: t0 });
    await closeSilent(db, plus(2 * 3600 + 1), 2 * 3600 * 1000);
    await Promise.allSettled([resumeMeeting(db, a.meetingId, plus(7300)), closeMeeting(db, a.meetingId, 'user', plus(7300))]);
    const r = await row(db, a.meetingId);
    // either order is valid, but the state must be consistent
    expect([{ state: r.state, reason: r.close_reason, ended: r.ended_at === null }]).toSatisfy((x: any[]) =>
      (x[0].state === 'active' && x[0].reason === null && x[0].ended) || (x[0].state === 'closed' && x[0].reason === 'user'));
    expect((await listActive(db)).length).toBe(r.state === 'active' ? 1 : 0);
  });
  it('одновременные продолжения и открытие оставляют одну активную встречу', async () => {
    const a = await openMeeting(db, { userId, title: 'a', now: t0 });
    await closeSilent(db, plus(2 * 3600 + 1), 2 * 3600 * 1000);
    await Promise.allSettled([resumeMeeting(db, a.meetingId, plus(7300)), openMeeting(db, { userId, title: 'b', now: plus(7301) }),
      resumeMeeting(db, a.meetingId, plus(7302))]);
    expect(await listActive(db)).toHaveLength(1);
  });
});
