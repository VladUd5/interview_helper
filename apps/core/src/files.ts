import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readFile as readDisk, readdir, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CoreError } from '@ia/shared';
import type { Db } from './db.js';
import { isUuid } from './ids.js';

const MAX_BYTES = 10_485_760;
const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png' };
const QUEUE_BATCH = 20;
const OPEN_DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

export async function saveFile(db: Db, dir: string, a: { meetingId: string; mime: string; data: Buffer }): Promise<{ key: string }> {
  const ext = EXT[a.mime];
  if (!ext) throw new CoreError('invalid', 'Допустимы только изображения jpeg и png');
  if (a.data.length > MAX_BYTES) throw new CoreError('invalid', 'Файл слишком большой. Не больше 10 МБ');
  if (!isUuid(a.meetingId)) throw new CoreError('not_found', 'Встреча не найдена');
  const meetingId = a.meetingId.toLowerCase();
  const key = `${meetingId}/${randomUUID()}.${ext}`;
  const path = join(dir, key);
  const client = await db.connect();
  let writing = false;
  let committing = false;
  try {
    await client.query('begin');
    // Serialize disk writes with history/account deletion and media retention.
    const meeting = await client.query("select 1 from meetings where id = $1 and (state = 'active' or media_erased_at is null) for update", [meetingId]);
    if (!meeting.rowCount) throw new CoreError('not_found', 'Встреча не найдена');
    await mkdir(dirname(path), { recursive: true });
    writing = true;
    await writeFile(path, a.data, { flag: 'wx' });
    await client.query('insert into files (key, meeting_id, mime, size) values ($1, $2, $3, $4)', [key, meetingId, a.mime, a.data.length]);
    await client.query(
      "update meetings set media_erased_at = null where id = $1 and state = 'active' and media_erased_at is not null",
      [meetingId],
    );
    committing = true;
    await client.query('commit');
    return { key };
  } catch (e) {
    if (writing && !committing && (e as NodeJS.ErrnoException).code !== 'EEXIST') {
      await rm(path, { force: true }).catch(() => undefined);
    }
    await client.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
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

/** Linux: hold directory descriptors, never follow a symlink, and only unlink flat meeting storage. */
export async function removeMeetingFiles(dir: string, meetingId: string): Promise<void> {
  if (!isUuid(meetingId)) throw new Error('Invalid meeting file directory');
  const root = await open(dir, OPEN_DIRECTORY).catch((error: unknown) => {
    if (!missing(error)) throw error;
  });
  if (!root) return;
  try {
    const path = join(`/proc/self/fd/${root.fd}`, meetingId);
    const meeting = await open(path, OPEN_DIRECTORY).catch(async (error: NodeJS.ErrnoException) => {
      if (missing(error)) return;
      if (error.code !== 'ENOTDIR' && error.code !== 'ELOOP') throw error;
      // If the entry is a symlink, unlink the link itself without following it.
      // unlink refuses a directory, including a directory swapped in concurrently.
      await unlink(path).catch((error: unknown) => { if (!missing(error)) throw error; });
    });
    if (!meeting) return;
    try {
      const pinned = `/proc/self/fd/${meeting.fd}`;
      for (const name of await readdir(pinned)) {
        await unlink(join(pinned, name)).catch((error: unknown) => { if (!missing(error)) throw error; });
      }
      try {
        await rmdir(path);
      } catch (error) {
        if (!missing(error)) throw error;
      }
    } finally {
      await meeting.close();
    }
  } finally {
    await root.close();
  }
}

/** Called inside a transaction. If the process dies after unlink, the next attempt simply sees no files. */
export async function purgeQueuedMeetingFiles(
  client: Pick<Db, 'query'>, dir: string, ownerId?: string,
): Promise<number> {
  const { rows } = await client.query<{ meeting_id: string }>(
    `select f.meeting_id from desktop_history_file_deletions f
     where case when $1::uuid is not null then f.owner_id = $1
       else not exists (select 1 from account_deletion_jobs j where j.owner_id = f.owner_id) end
     order by f.meeting_id limit $2 for update of f skip locked`, [ownerId ?? null, QUEUE_BATCH],
  );
  for (const { meeting_id } of rows) {
    await removeMeetingFiles(dir, meeting_id);
    await client.query('delete from desktop_history_file_deletions where meeting_id = $1', [meeting_id]);
  }
  return rows.length;
}

export async function purgeDeletedHistoryFiles(db: Db, dir: string): Promise<void> {
  const client = await db.connect();
  try {
    await client.query('begin');
    await purgeQueuedMeetingFiles(client, dir);
    await client.query('commit');
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
