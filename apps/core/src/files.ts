import { randomUUID } from 'node:crypto';
import { mkdir, rm, readFile as readDisk, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CoreError } from '@ia/shared';
import type { Db } from './db.js';
import { isUuid } from './ids.js';

const MAX_BYTES = 10_485_760;
const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png' };

export async function saveFile(db: Db, dir: string, a: { meetingId: string; mime: string; data: Buffer }): Promise<{ key: string }> {
  const ext = EXT[a.mime];
  if (!ext) throw new CoreError('invalid', 'Допустимы только изображения jpeg и png');
  if (a.data.length > MAX_BYTES) throw new CoreError('invalid', 'Файл слишком большой. Не больше 10 МБ');
  const meeting = isUuid(a.meetingId) ? await db.query('select 1 from meetings where id = $1', [a.meetingId]) : null;
  if (!meeting?.rowCount) throw new CoreError('not_found', 'Встреча не найдена');
  const key = `${a.meetingId}/${randomUUID()}.${ext}`;
  const path = join(dir, key);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, a.data);
  try {
    await db.query('insert into files (key, meeting_id, mime, size) values ($1, $2, $3, $4)', [key, a.meetingId, a.mime, a.data.length]);
  } catch (e) {
    await rm(path, { force: true });
    throw e;
  }
  return { key };
}

/** The key is looked up in the table first, so it never reaches the file system unchecked. */
export async function readFile(db: Db, dir: string, key: string): Promise<{ mime: string; data: Buffer }> {
  const { rows } = await db.query('select mime from files where key = $1', [key]);
  if (!rows[0]) throw new CoreError('not_found', 'Файл не найден');
  try {
    return { mime: rows[0].mime, data: await readDisk(join(dir, key)) };
  } catch {
    throw new CoreError('not_found', 'Файл не найден');
  }
}

/** Each durable cleanup is idempotent: a crash between rm and commit just retries rm. */
export async function purgeDeletedHistoryFiles(db: Db, dir: string): Promise<void> {
  const client = await db.connect();
  try {
    await client.query('begin');
    const { rows } = await client.query<{ meeting_id: string }>(
      'select meeting_id from desktop_history_file_deletions order by meeting_id limit 20 for update skip locked');
    for (const { meeting_id } of rows) {
      await rm(join(dir, meeting_id), { recursive: true, force: true });
      await client.query('delete from desktop_history_file_deletions where meeting_id = $1', [meeting_id]);
    }
    await client.query('commit');
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}
