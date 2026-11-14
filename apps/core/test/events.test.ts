import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db.js';
import { allowEmail } from '../src/auth/codes.js';
import { listCatalog, parseCatalog, syncCatalog } from '../src/catalog.js';
import { openMeeting, resumeMeeting } from '../src/meetings.js';
import { ingestEvents, meetingFeed } from '../src/events.js';
import { addSamples, recomputeMedians } from '../src/latency.js';
import { insertContext, insertUser, testDb } from './helpers/db.js';
import { T0 as t0, alive, answer, newId, utter } from './helpers/meetings.js';

let db: Db; let drop: () => Promise<void>; let userId: string; let n = 0;
beforeAll(async () => {
  ({ db, drop } = await testDb());
  await syncCatalog(db, parseCatalog(readFileSync('config/catalog.dev.yaml', 'utf8')));
});
afterAll(async () => { await drop(); });
beforeEach(async () => {
  for (const t of ['latency_samples', 'files', 'meeting_events', 'meetings', 'contexts', 'users']) await db.query(`delete from ${t}`);
  const label = `u${++n}`;
  userId = await insertUser(db, label); await insertContext(db, label); await allowEmail(db, `${label}@example.com`);
});
const open = async (): Promise<string> => (await openMeeting(db, { userId, title: 'a', now: t0 })).meetingId;

describe('events', () => {
  it('повтор события не создаёт дубль; порядок ленты — по времени узла', async () => {
    const m = await open();
    const e1 = utter(m, 2000, 'второй'), e0 = utter(m, 1000, 'первый');
    expect(await ingestEvents(db, [e1, e0, e1], t0)).toEqual({ accepted: 2 });
    expect(await ingestEvents(db, [e1], t0)).toEqual({ accepted: 0 });
    expect((await meetingFeed(db, m)).map((e: any) => e.text)).toEqual(['первый', 'второй']);
  });
  it('события неизвестной встречи пропускаются без ошибки', async () => {
    expect(await ingestEvents(db, [utter(newId(), 1, 'x')], t0)).toEqual({ accepted: 0 });
  });
  it('лента возвращает событие в исходной форме', async () => {
    const m = await open();
    const e = answer(m, { model: 'fake-smart', request: 1, modelFirst: 2, outcome: 'cut' });
    await ingestEvents(db, [e], t0);
    expect(await meetingFeed(db, m)).toEqual([e]);
  });
  it('last_event_at не идёт назад', async () => {
    const m = await open();
    await ingestEvents(db, [alive(m, 1)], new Date(t0.getTime() + 5000));
    await ingestEvents(db, [alive(m, 2)], t0);
    const r = await db.query('select last_event_at from meetings where id = $1', [m]);
    expect(r.rows[0].last_event_at.getTime()).toBe(t0.getTime() + 5000);
  });
  it('продолжение отдаёт только реплики, запросы и ответы по возрастанию', async () => {
    const m = await open();
    await ingestEvents(db, [utter(m, 3000, 'c'), alive(m, 2500), utter(m, 1000, 'a')], t0);
    const r = await resumeMeeting(db, m, t0);
    expect(r.events.map((e: any) => e.text)).toEqual(['a', 'c']);
  });
  it('в продолжении не больше 200 последних событий', async () => {
    const m = await open();
    await ingestEvents(db, Array.from({ length: 205 }, (_, i) => utter(m, i + 1, String(i))), t0);
    const r = await resumeMeeting(db, m, t0);
    expect(r.events).toHaveLength(200);
    expect((r.events[0] as any).text).toBe('5');
  });
  it('ответ даёт замер скорости, медиана считается за сутки', async () => {
    const m = await open();
    await ingestEvents(db, [answer(m, { model: 'fake-smart', request: 1000, modelFirst: 1900, outcome: 'done' })], t0);
    await addSamples(db, 'probe', [{ model: 'fake-smart', firstTokenMs: 1100, at: t0.getTime() },
                                   { model: 'fake-smart', firstTokenMs: 5000, at: t0.getTime() - 25 * 3600 * 1000 }]);
    await recomputeMedians(db, t0);
    const cat = await listCatalog(db);
    expect(cat.find((x) => x.key === 'fake-smart')!.medianFirstTokenMs).toBe(1000);
    expect(cat.find((x) => x.key === 'fake-fast')!.medianFirstTokenMs).toBeNull();
  });
  it('ответ не со статусом done замера не даёт', async () => {
    const m = await open();
    await ingestEvents(db, [answer(m, { model: 'fake-smart', request: 1000, modelFirst: 1900, outcome: 'cut' })], t0);
    expect((await db.query('select 1 from latency_samples')).rowCount).toBe(0);
  });
  it('сбой при записи замера откатывает и события', async () => {
    const m = await open();
    await db.query('alter table latency_samples rename to latency_samples_off');
    try {
      const ok = answer(m, { model: 'fake-smart', request: 0, modelFirst: 900, outcome: 'done' });
      await expect(ingestEvents(db, [utter(m, 1, 'x'), ok], t0)).rejects.toThrow();
    } finally {
      await db.query('alter table latency_samples_off rename to latency_samples');
    }
    expect(await meetingFeed(db, m)).toEqual([]);
  });
  it('NUL в строках события вырезается, событие сохраняется', async () => {
    const m = await open();
    const e = { ...utter(m, 1, 'а\u0000б'), lane: 'them' } as any;
    expect(await ingestEvents(db, [e], t0)).toEqual({ accepted: 1 });
    expect((await meetingFeed(db, m)).map((x: any) => x.text)).toEqual(['аб']);
    const a = answer(m, { model: 'fake\u0000-smart', request: 1, modelFirst: 5, outcome: 'done' });
    await expect(ingestEvents(db, [a], t0)).resolves.toEqual({ accepted: 1 });
  });
  it('событие с недопустимым at пропускается, остальные сохраняются', async () => {
    const m = await open();
    const good = utter(m, 5, 'ok');
    const bad = [utter(m, 1e300, 'big'), utter(m, -1, 'neg'), utter(m, 8.64e15 + 1, 'over')];
    expect(await ingestEvents(db, [...bad, good], t0)).toEqual({ accepted: 1 });
    expect((await meetingFeed(db, m)).map((x: any) => x.text)).toEqual(['ok']);
  });
  it('замер вне 0..2147483647 пропускается, само событие сохраняется', async () => {
    const m = await open();
    const huge = answer(m, { model: 'fake-smart', request: 0, modelFirst: 5e12, outcome: 'done' });
    const negative = answer(m, { model: 'fake-smart', request: 10, modelFirst: 5, outcome: 'done' });
    expect(await ingestEvents(db, [huge, negative], t0)).toEqual({ accepted: 2 });
    expect((await db.query('select 1 from latency_samples')).rowCount).toBe(0);
    expect(await meetingFeed(db, m)).toHaveLength(2);
  });
});
