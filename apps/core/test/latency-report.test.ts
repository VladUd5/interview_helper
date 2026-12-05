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

  it('CLI изолирует окно эксперимента, включая обе границы и счётчики отмен', async () => {
    await ingestEvents(db, [
      ...[-1, 0, 1, 2].map((minute) => answer(m, {
        model: `window-${minute}`, outcome: 'done', at: plus(minute).getTime(),
        marks: { speechEnd: 0, clientFirst: 1500 },
      })),
      ...[-1, 0, 1, 2].map((minute) => request(m, 'auto', plus(minute).getTime())),
      service(m, 'prep_cancelled', plus(-1).getTime(), { reason: 'speech' }),
      service(m, 'prep_cancelled', plus(0).getTime(), { reason: 'speech' }),
      service(m, 'prep_cancelled', plus(1).getTime(), { reason: 'speech' }),
      service(m, 'prep_cancelled', plus(2).getTime(), { reason: 'speech' }),
    ], t0);
    const out: string[] = [];
    const signer = await createSigner((await generateKeyPair()).privatePem);
    expect(await runCli(['latency', 'report', '--from', plus(0).toISOString(), '--to', plus(1).toISOString()], {
      db, signer, out: (line) => out.push(line),
    })).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('window-0'); expect(text).toContain('window-1');
    expect(text).not.toContain('window--1'); expect(text).not.toContain('window-2');
    expect(text).toContain('отменённых подготовок: 2 из 4');
  });

  it.each(['', '.1', '.12', '.123'])('CLI принимает UTC с дробной частью %j и сохраняет формат stdout', async (fraction) => {
    const from = `2026-01-01T10:00:00${fraction}Z`, to = `2026-01-01T10:00:01${fraction}Z`;
    await ingestEvents(db, [from, to].map((at) => answer(m, {
      model: 'fake-smart', outcome: 'done', at: new Date(at).getTime(),
      marks: { speechEnd: 0, pause: 300, request: 310, modelFirst: 900, confirm: 1100, clientFirst: 1500 },
    })), t0);
    const out: string[] = [];
    const signer = await createSigner((await generateKeyPair()).privatePem);
    expect(await runCli(['latency', 'report', '--from', from, '--to', to], { db, signer, out: (line) => out.push(line) })).toBe(0);
    expect(out).toEqual([
      'модель\tответов\tитог\tпауза\tрешение\tзапрос\tпервый токен\tподтверждение\tклиенту\tдобавка узла',
      'fake-smart\t2\t1500/1500\t300/300\t-\t310/310\t900/900\t1100/1100\t1500/1500\t10',
      'отменённых подготовок: 0 из 0',
    ]);
  });

  it.each([
    { options: [], sixDaysIncluded: true },
    { options: ['--days', '1'], sixDaysIncluded: false },
  ])('CLI сохраняет default 7 дней и явный период $options', async ({ options, sixDaysIncluded }) => {
    const now = Date.now();
    await ingestEvents(db, [0, 6, 8].map((days) => answer(m, {
      model: `days-${days}`, outcome: 'done', at: now - days * 86_400_000,
      marks: { speechEnd: 0, clientFirst: 1500 },
    })), t0);
    const out: string[] = [];
    const signer = await createSigner((await generateKeyPair()).privatePem);
    expect(await runCli(['latency', 'report', ...options], { db, signer, out: (line) => out.push(line) })).toBe(0);
    expect(out.join('\n')).toContain('days-0');
    expect(out.join('\n').includes('days-6')).toBe(sixDaysIncluded);
    expect(out.join('\n')).not.toContain('days-8');
  });

  it.each([
    ['--from', '2026-01-01T10:00:00Z'],
    ['--to', '2026-01-01T10:00:00Z'],
    ['--from', 'bad', '--to', '2026-01-01T10:00:00Z'],
    ['--from', '2026-02-30T10:00:00Z', '--to', '2026-03-02T10:00:00Z'],
    ['--from', '2026-01-01T10:00:00', '--to', '2026-01-01T11:00:00Z'],
    ['--from', '2026-01-01T10:00:00+00:00', '--to', '2026-01-01T11:00:00Z'],
    ['--from', '2026-01-01T10:00:00.1234Z', '--to', '2026-01-01T11:00:00Z'],
    ['--from', '2026-01-01T24:00:00Z', '--to', '2026-01-02T01:00:00Z'],
    ['--from', '2026-01-01T11:00:00Z', '--to', '2026-01-01T10:00:00Z'],
    ['--from', '2026-01-01T10:00:00Z', '--to', '2026-01-01T10:00:00Z'],
    ['--from', '2026-01-01T10:00:00Z', '--to', '2026-01-01T11:00:00Z', '--days', '1'],
    ['--days', '1e300'],
  ])('CLI отклоняет ошибочный период %j одной строкой', async (...options) => {
    const out: string[] = [];
    const signer = await createSigner((await generateKeyPair()).privatePem);
    expect(await runCli(['latency', 'report', ...options], { db, signer, out: (line) => out.push(line) })).toBe(1);
    expect(out).toHaveLength(1);
  });
});
