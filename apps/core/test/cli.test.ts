import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { generateKeyPair } from '@ia/shared';
import type { Db } from '../src/db.js';
import { runCli } from '../src/cli.js';
import { createSigner } from '../src/auth/tokens.js';
import { confirmCode, requestCode } from '../src/auth/codes.js';
import { buildSnapshot } from '../src/snapshot.js';
import { getContext } from '../src/contexts.js';
import { openMeeting } from '../src/meetings.js';
import { ingestEvents } from '../src/events.js';
import { TEST_URL, testDb, insertUser } from './helpers/db.js';
import { T0, utter } from './helpers/meetings.js';

let db: Db;
let drop: () => Promise<void>;
let signer: Awaited<ReturnType<typeof createSigner>>;
let dir: string;
const catalog = fileURLToPath(new URL('../../../config/catalog.dev.yaml', import.meta.url));

beforeAll(async () => {
  ({ db, drop } = await testDb());
  signer = await createSigner((await generateKeyPair()).privatePem);
  dir = mkdtempSync(join(tmpdir(), 'ia-cli-'));
});
afterAll(async () => {
  await drop();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  await db.query('truncate meeting_events, meetings, contexts, user_settings, users, login_codes, allowed_emails cascade');
});

const run = async (...argv: string[]) => {
  const out: string[] = [];
  const code = await runCli(argv, { db, signer, out: (l) => out.push(l) });
  return { code, out };
};
const userIdOf = async (email: string): Promise<string> =>
  (await db.query('select id from users where email = $1', [email])).rows[0].id;

describe('admin cli', () => {
  it('список разрешённых', async () => {
    await run('allow', 'add', 'A@b.c');
    expect((await run('allow', 'list')).out).toEqual(['a@b.c']);
    await run('allow', 'remove', 'a@b.c');
    expect((await run('allow', 'list')).out).toEqual([]);
  });

  it('код вручную подходит для входа', async () => {
    await run('allow', 'add', 'a@b.c');
    const { out } = await run('code', 'issue', 'a@b.c');
    expect(out).toHaveLength(1);
    expect((await confirmCode(db, 'a@b.c', out[0]!, new Date())).email).toBe('a@b.c');
  });

  it('code issue обходит ограничение раз в минуту и заменяет прежний код', async () => {
    await run('allow', 'add', 'a@b.c');
    await requestCode(db, 'a@b.c', new Date(), '111111');
    const { code, out } = await run('code', 'issue', 'a@b.c');
    expect(code).toBe(0);
    await expect(confirmCode(db, 'a@b.c', '111111', new Date())).rejects.toMatchObject({ code: 'invalid_code' });
    const again = await run('code', 'issue', 'a@b.c');
    expect(again.code).toBe(0);
    expect((await confirmCode(db, 'a@b.c', again.out[0]!, new Date())).email).toBe('a@b.c');
    expect(out[0]).toMatch(/^\d{6}$/);
  });

  it('code issue для почты не из списка — код 1', async () => {
    const r = await run('code', 'issue', 'x@y.z');
    expect(r.code).toBe(1);
    expect(r.out).toHaveLength(1);
  });

  it('модель, язык, два ответа попадают в снимок', async () => {
    await run('catalog', 'sync', catalog); await run('allow', 'add', 'a@b.c');
    expect((await run('user', 'set-model', 'a@b.c', 'text', 'fake-backup')).code).toBe(0);
    await run('user', 'set', 'a@b.c', 'language', 'en'); await run('user', 'set', 'a@b.c', 'dual', 'on');
    const s = await buildSnapshot(db, await userIdOf('a@b.c'), 'm1');
    expect([s.models.text.primary.key, s.language, s.settings.dualAnswer]).toEqual(['fake-backup', 'en', true]);
  });

  it('user show печатает пользователя, модели, язык и два ответа', async () => {
    await run('catalog', 'sync', catalog); await run('allow', 'add', 'a@b.c');
    await run('user', 'set', 'a@b.c', 'dual', 'on');
    const r = await run('user', 'show', 'a@b.c');
    expect(r.code).toBe(0);
    const text = r.out.join('\n');
    expect(text).toContain('a@b.c');
    expect(text).toContain('fake-smart');
    expect(text).toMatch(/язык.*ru/);
    expect(text).toMatch(/два ответа.*вкл/);
  });

  it('контекст из файла, термины и показ', async () => {
    const tmp = join(dir, 'ctx.txt');
    writeFileSync(tmp, 'Go, 5 лет'); await run('allow', 'add', 'a@b.c');
    await run('context', 'set', 'a@b.c', '--file', tmp); await run('context', 'terms', 'a@b.c', 'goroutine,Kafka');
    expect(await getContext(db, await userIdOf('a@b.c'))).toEqual({ text: 'Go, 5 лет', terms: ['goroutine', 'Kafka'] });
    expect((await run('context', 'show', 'a@b.c')).out.join('\n')).toContain('Go, 5 лет');
  });

  it('команды с почтой работают до первого входа и заводят пустой активный контекст', async () => {
    await run('allow', 'add', 'new@b.c');
    expect((await run('user', 'show', 'new@b.c')).code).toBe(0);
    const id = await userIdOf('new@b.c');
    expect((await db.query('select 1 from contexts where user_id = $1 and active', [id])).rowCount).toBe(1);
    expect((await run('context', 'show', 'new@b.c')).code).toBe(0);
    expect((await db.query('select 1 from contexts where user_id = $1', [id])).rowCount).toBe(1);
  });

  it('каталог: sync, list, enable и disable', async () => {
    expect((await run('catalog', 'sync', catalog)).code).toBe(0);
    const list = await run('catalog', 'list');
    expect(list.out.find((l) => l.includes('fake-backup'))).toMatch(/fake-backup\s+text\s+вкл/);
    expect((await run('catalog', 'disable', 'fake-backup')).code).toBe(0);
    expect((await run('catalog', 'list')).out.find((l) => l.includes('fake-backup'))).toMatch(/выкл/);
    expect((await run('catalog', 'enable', 'fake-backup')).code).toBe(0);
    expect((await run('catalog', 'enable', 'nope')).code).toBe(1);
  });

  it('ошибки дают код 1 и одну строку без «Пользователь не найден»', async () => {
    const r = await run('user', 'set-model', 'nobody@x.y', 'text', 'fake-fast');
    expect(r.code).toBe(1); expect(r.out).toHaveLength(1);
    expect(r.out[0]).not.toContain('Пользователь не найден');
    for (const argv of [['nonsense'], ['user', 'set', 'a@b.c', 'language', 'xx'], ['allow'], ['meetings', 'show', 'не-номер']]) {
      const e = await run(...argv);
      expect(e.code).toBe(1); expect(e.out).toHaveLength(1);
    }
    expect((await run('allow', 'list')).code).toBe(0);
  });

  it('строка ошибки уходит в err, если он задан, обычный вывод остаётся в out', async () => {
    const out: string[] = []; const err: string[] = [];
    const code = await runCli(['nonsense'], { db, signer, out: (l) => out.push(l), err: (l) => err.push(l) });
    expect(code).toBe(1); expect(out).toEqual([]); expect(err).toHaveLength(1);
  });

  it('точка входа: ошибка в stderr, плохой JWT_PRIVATE_KEY не мешает командам без подписи', () => {
    const schema = (async () => (await db.query('select current_schema() as s')).rows[0].s)();
    return schema.then((s) => {
      const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
      const env = { ...process.env, DATABASE_URL: TEST_URL, PGOPTIONS: `-c search_path=${s}`, JWT_PRIVATE_KEY: '/no/such/key.pem' };
      const ok = spawnSync('npx', ['tsx', cli, 'allow', 'list'], { env, encoding: 'utf8' });
      expect(ok.status).toBe(0);
      expect(ok.stderr).toBe('');
      const bad = spawnSync('npx', ['tsx', cli, 'nonsense'], { env, encoding: 'utf8' });
      expect(bad.status).toBe(1);
      expect(bad.stdout).toBe('');
      expect(bad.stderr.trim().split('\n')).toHaveLength(1);
    });
  }, 60_000);

  it('meetings active и show печатают ленту по порядку', async () => {
    const userId = await insertUser(db, 'u1');
    await run('allow', 'add', 'u1@example.com');
    const m = (await openMeeting(db, { userId, title: 'a', now: T0 })).meetingId;
    await ingestEvents(db, [utter(m, 1000, 'первый'), utter(m, 2000, 'второй')], T0);
    const { out } = await run('meetings', 'show', m);
    expect(out.findIndex((l) => l.includes('первый'))).toBeLessThan(out.findIndex((l) => l.includes('второй')));
    expect(out.find((l) => l.includes('первый'))).toMatch(/\d{4}-\d{2}-\d{2}T/);
    const active = await run('meetings', 'active');
    expect(active.out).toHaveLength(1);
    expect(active.out[0]).toContain(m);
  });
});
