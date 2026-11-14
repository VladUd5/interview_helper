import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { generateKeyPair } from '@ia/shared';
import type { Db } from '../src/db.js';
import { allowEmail } from '../src/auth/codes.js';
import { parseCatalog, syncCatalog } from '../src/catalog.js';
import { runCli } from '../src/cli.js';
import { createSigner } from '../src/auth/tokens.js';
import { openMeeting } from '../src/meetings.js';
import { ingestEvents } from '../src/events.js';
import { latencyReport } from '../src/latency.js';
import { insertContext, insertUser, testDb } from './helpers/db.js';
import { T0 as t0, answer, request, service } from './helpers/meetings.js';

let db: Db; let drop: () => Promise<void>; let m: string; let n = 0;
beforeAll(async () => {
  ({ db, drop } = await testDb());
  await syncCatalog(db, parseCatalog(readFileSync('config/catalog.dev.yaml', 'utf8')));
});
afterAll(async () => { await drop(); });
beforeEach(async () => {
  for (const t of ['latency_samples', 'meeting_events', 'meetings', 'contexts', 'users']) await db.query(`delete from ${t}`);
  const label = `u${++n}`;
  const userId = await insertUser(db, label); await insertContext(db, label); await allowEmail(db, `${label}@example.com`);
  m = (await openMeeting(db, { userId, title: 'a', now: t0 })).meetingId;
});
const plus = (min: number): Date => new Date(t0.getTime() + min * 60_000);

describe('latency report', () => {
  it('отчёт: итог, шаги, добавка узла', async () => {
    await ingestEvents(db, [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000].map((d, i) =>
      answer(m, { model: 'fake-smart', outcome: 'done', id: i, marks: { speechEnd: 0, pause: 300, request: 310 + i, modelFirst: 900, confirm: 1100, clientFirst: 1200 + d, end: 3000 } })), t0);
    const { rows } = await latencyReport(db, { from: plus(-60), to: plus(60) });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ model: 'fake-smart', answers: 10, totalP50: 1700, totalP90: 2100, overheadP95: 19 });
    expect(rows[0]!.steps.pause).toEqual({ p50: 300, p90: 300 });
    expect(rows[0]!.steps.decision).toBeNull();
  });
  it('добавка узла считается только по ответам основной модели', async () => {
    const marks = { speechEnd: 0, pause: 300, confirm: 1100, modelFirst: 4000, clientFirst: 4100 };
    await ingestEvents(db, [
      answer(m, { model: 'fake-smart', outcome: 'done', marks: { ...marks, request: 310 } }),
      answer(m, { model: 'fake-smart', outcome: 'done', fallbackIndex: 1, marks: { ...marks, request: 3300 } }),
    ], t0);
    const { rows } = await latencyReport(db, { from: plus(-60), to: plus(60) });
    expect(rows[0]).toMatchObject({ answers: 2, overheadP95: 10 });
  });
  it('ответы без speechEnd и неудачные в отчёт не входят', async () => {
    await ingestEvents(db, [answer(m, { model: 'x', outcome: 'done', marks: { request: 1, modelFirst: 2, clientFirst: 3 } }),
      answer(m, { model: 'x', outcome: 'failed', marks: { speechEnd: 0, clientFirst: 5 } })], t0);
    expect((await latencyReport(db, { from: plus(-60), to: plus(60) })).rows).toEqual([]);
  });
  it('события вне периода не входят', async () => {
    await ingestEvents(db, [answer(m, { model: 'x', outcome: 'cut', marks: { speechEnd: 0, clientFirst: 5 } })], t0);
    expect((await latencyReport(db, { from: plus(1), to: plus(60) })).rows).toEqual([]);
  });
  it('доля отменённых подготовок', async () => {
    await ingestEvents(db, [request(m, 'auto'), request(m, 'auto'), request(m, 'ask'), service(m, 'prep_cancelled', t0.getTime(), { reason: 'speech' })], t0);
    expect(await latencyReport(db, { from: plus(-60), to: plus(60) })).toMatchObject({ announced: 2, prepCancelled: 1 });
  });
  it('в отмены входят только продолжения речи: speech и replaced', async () => {
    const at = t0.getTime();
    await ingestEvents(db, [request(m, 'auto'),
      ...['speech', 'replaced', 'classifier', 'ask', 'auto_off'].map((reason) => service(m, 'prep_cancelled', at, { reason })),
      service(m, 'prep_cancelled', at)], t0);
    expect(await latencyReport(db, { from: plus(-60), to: plus(60) })).toMatchObject({ announced: 1, prepCancelled: 2 });
  });
  it('команда печатает строку по модели и строку отмен', async () => {
    const now = Date.now();
    await ingestEvents(db, [
      answer(m, { model: 'fake-smart', outcome: 'done', at: now, marks: { speechEnd: 0, pause: 300, request: 310, modelFirst: 900, confirm: 1100, clientFirst: 1500, end: 3000 } }),
      request(m, 'auto', now), request(m, 'auto', now), service(m, 'prep_cancelled', now, { reason: 'speech' })], t0);
    const out: string[] = [];
    const signer = await createSigner((await generateKeyPair()).privatePem);
    const code = await runCli(['latency', 'report', '--days', '1'], { db, signer, out: (l) => out.push(l) });
    expect(code).toBe(0);
    expect(out.join('\n')).toMatch(/fake-smart[\s\S]*отменённых подготовок: 1 из 3/);
  });
});
