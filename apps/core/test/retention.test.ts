import { mkdtemp, mkdir, rm, utimes, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCoreConfig } from '../src/config.js';
import { DEFAULT_RETENTION_DAYS, runRetentionCleanup } from '../src/jobs.js';

const MEETING_UUID = '11111111-1111-4111-8111-111111111111';
const EMPTY_UUID = '22222222-2222-4222-8222-222222222222';

describe('retention cleanup (3-day technical garbage policy)', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('defaults RETENTION_DAYS to 3 and enforces safe bounds', () => {
    expect(DEFAULT_RETENTION_DAYS).toBe(3);
    expect(loadCoreConfig({}).retentionDays).toBe(3);
    expect(loadCoreConfig({ RETENTION_DAYS: '7' }).retentionDays).toBe(7);
    expect(loadCoreConfig({ RETENTION_DAYS: '0' }).retentionDays).toBe(1);
    expect(loadCoreConfig({ RETENTION_DAYS: '9999' }).retentionDays).toBe(365);
  });

  it('deletes expired login_codes, old desktop_auth_handoffs, old latency_samples, and only old orphaned files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'replika-retention-'));
    tempDirs.push(dir);

    const now = new Date('2026-12-10T12:00:00.000Z');
    const fourDaysAgo = new Date(now.getTime() - 4 * 86_400_000);
    const oneDayAgo = new Date(now.getTime() - 1 * 86_400_000);

    const meetingDir = join(dir, MEETING_UUID);
    const emptyDir = join(dir, EMPTY_UUID);
    const nonUuidDir = join(dir, 'custom-dir');
    await mkdir(meetingDir, { recursive: true });
    await mkdir(emptyDir, { recursive: true });
    await mkdir(nonUuidDir, { recursive: true });

    const trackedOldPath = join(meetingDir, 'tracked-old.png');
    const orphanOldPath = join(meetingDir, 'orphan-old.png');
    const orphanFreshPath = join(meetingDir, 'orphan-fresh.png');
    const nonUuidFile = join(nonUuidDir, 'keep.txt');

    await writeFile(trackedOldPath, Buffer.from('tracked'));
    await writeFile(orphanOldPath, Buffer.from('orphan-old'));
    await writeFile(orphanFreshPath, Buffer.from('orphan-fresh'));
    await writeFile(nonUuidFile, Buffer.from('keep'));

    await utimes(trackedOldPath, fourDaysAgo, fourDaysAgo);
    await utimes(orphanOldPath, fourDaysAgo, fourDaysAgo);
    await utimes(orphanFreshPath, oneDayAgo, oneDayAgo);
    await utimes(nonUuidFile, fourDaysAgo, fourDaysAgo);
    await utimes(emptyDir, fourDaysAgo, fourDaysAgo);

    const trackedKeys = new Set([`${MEETING_UUID}/tracked-old.png`]);
    const calls: { sql: string; params: unknown[] }[] = [];

    const mockDb = {
      async query<R = Record<string, unknown>>(sql: string, params: unknown[] = []) {
        calls.push({ sql, params });
        if (sql.startsWith('delete from login_codes')) {
          return { rows: [] as R[], rowCount: 2 };
        }
        if (sql.startsWith('delete from desktop_auth_handoffs')) {
          return { rows: [] as R[], rowCount: 4 };
        }
        if (sql.startsWith('delete from latency_samples')) {
          return { rows: [] as R[], rowCount: 15 };
        }
        if (sql.startsWith('select key from files where key = any')) {
          const keys = params[0] as string[];
          const matched = keys.filter((k) => trackedKeys.has(k)).map((key) => ({ key }));
          return { rows: matched as R[], rowCount: matched.length };
        }
        if (sql.startsWith('select key from files where meeting_id')) {
          return { rows: [] as R[], rowCount: 0 };
        }
        throw new Error(`Unexpected SQL in retention test: ${sql}`);
      },
    };

    const result = await runRetentionCleanup(mockDb as never, now, {
      retentionDays: 3,
      filesDir: dir,
    });

    expect(result).toEqual({
      loginCodesDeleted: 2,
      authHandoffsDeleted: 4,
      latencySamplesDeleted: 15,
      orphanFilesDeleted: 1,
      orphanDirsDeleted: 1,
    });

    // Cutoff must be exactly now - 3 days for handoffs and latency_samples.
    const expectedCutoff = new Date(now.getTime() - 3 * 86_400_000);
    expect(calls[0]?.params[0]).toEqual(now);
    expect(calls[1]?.params[0]).toEqual(expectedCutoff);
    expect(calls[2]?.params[0]).toEqual(expectedCutoff);

    // Never queries user tables like meetings, documents, contexts, evidence_reviews.
    for (const c of calls) {
      expect(c.sql).not.toMatch(/meetings|meeting_events|documents|contexts|evidence_reviews/i);
    }

    // Filesystem assertions:
    await expect(stat(orphanOldPath)).rejects.toThrow();
    await expect(stat(emptyDir)).rejects.toThrow();
    await expect(stat(trackedOldPath)).resolves.toBeDefined();
    await expect(stat(orphanFreshPath)).resolves.toBeDefined();
    await expect(stat(nonUuidFile)).resolves.toBeDefined();
  });

  it('handles missing filesDir gracefully without throwing', async () => {
    const mockDb = {
      async query() {
        return { rows: [], rowCount: 0 };
      },
    };
    const result = await runRetentionCleanup(mockDb as never, new Date(), {
      retentionDays: 3,
      filesDir: '/tmp/nonexistent-replika-retention-dir-xyz',
    });
    expect(result.orphanFilesDeleted).toBe(0);
    expect(result.orphanDirsDeleted).toBe(0);
  });
});
