import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/db.js';
import { allowEmail } from '../src/auth/codes.js';
import { openMeeting } from '../src/meetings.js';
import { readFile, saveFile } from '../src/files.js';
import { insertContext, insertUser, testDb } from './helpers/db.js';
import { T0 as t0, newId } from './helpers/meetings.js';

let db: Db; let drop: () => Promise<void>; let dir: string; let m: string;
beforeAll(async () => {
  ({ db, drop } = await testDb());
  dir = mkdtempSync(join(tmpdir(), 'ia-files-'));
  const userId = await insertUser(db, 'f1'); await insertContext(db, 'f1'); await allowEmail(db, 'f1@example.com');
  const { syncCatalog, parseCatalog } = await import('../src/catalog.js');
  const { readFileSync } = await import('node:fs');
  await syncCatalog(db, parseCatalog(readFileSync('config/catalog.dev.yaml', 'utf8')));
  m = (await openMeeting(db, { userId, title: 'a', now: t0 })).meetingId;
});
afterAll(async () => { await drop(); rmSync(dir, { recursive: true, force: true }); });

describe('files', () => {
  it('файл сохраняется и читается; чужой тип и слишком большой отклоняются', async () => {
    const { key } = await saveFile(db, dir, { meetingId: m, mime: 'image/jpeg', data: Buffer.from([1, 2, 3]) });
    expect(key).toMatch(new RegExp(`^${m}/[0-9a-f-]{36}\\.jpg$`));
    expect((await readFile(db, dir, key)).data).toEqual(Buffer.from([1, 2, 3]));
    await expect(saveFile(db, dir, { meetingId: m, mime: 'text/html', data: Buffer.from('x') })).rejects.toMatchObject({ code: 'invalid' });
    await expect(saveFile(db, dir, { meetingId: m, mime: 'image/png', data: Buffer.alloc(10485761) })).rejects.toMatchObject({ code: 'invalid' });
  });
  it('ключ вне таблицы не читается', async () => {
    await expect(readFile(db, dir, '../../etc/passwd')).rejects.toMatchObject({ code: 'not_found' });
    await expect(readFile(db, dir, `${newId()}/x.jpg`)).rejects.toMatchObject({ code: 'not_found' });
  });
  it('файл неизвестной встречи не сохраняется', async () => {
    await expect(saveFile(db, dir, { meetingId: newId(), mime: 'image/png', data: Buffer.from('x') })).rejects.toMatchObject({ code: 'not_found' });
  });
});
