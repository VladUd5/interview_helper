import { readdir, rm, rmdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Logger } from 'pino';
import type { Db } from './db.js';
import { loadCoreConfig } from './config.js';
import { closeSilent } from './meetings.js';
import { recomputeMedians } from './latency.js';
import { indexNextDocument, indexNextSemanticDocument } from './documents.js';
import type { EmbeddingProvider } from './embedding-provider.js';
import { purgeDeletedHistoryFiles } from './files.js';
import { isUuid } from './ids.js';
import { reconcileBilling } from './billing.js';
import { createYooKassa } from './billing-yookassa.js';
import { commercialPolicy } from './commercial-policy.js';
import { reconcileUsage } from './entitlements.js';
import { runAccountDeletion, runAccountRetention } from './account-data-deletion.js';

const cfg = loadCoreConfig({});
const DOCUMENT_INDEX_INTERVAL_MS = 1_000;
const SEMANTIC_INDEX_INTERVAL_MS = 1_500;
const RETENTION_INTERVAL_MS = 60 * 60_000;
const ACCOUNT_DELETION_INTERVAL_MS = 5_000;
export const DEFAULT_RETENTION_DAYS = 3;

export interface RetentionCleanupOptions {
  retentionDays?: number;
  filesDir?: string;
}

export interface RetentionCleanupResult {
  loginCodesDeleted: number;
  authHandoffsDeleted: number;
  latencySamplesDeleted: number;
  orphanFilesDeleted: number;
  orphanDirsDeleted: number;
}

/** Deletes expired login codes; returns how many. */
export async function runCleanup(db: Db, now: Date): Promise<number> {
  const { rowCount } = await db.query('delete from login_codes where expires_at <= $1', [now]);
  await db.query('delete from auth_rate_buckets where expires_at <= $1', [now]);
  await db.query('delete from account_sessions where expires_at <= $1', [now]);
  return rowCount ?? 0;
}

/**
 * Deletes only technical garbage older than `retentionDays` (default 3 days):
 * - expired `login_codes`
 * - expired `desktop_auth_handoffs`
 * - old technical `latency_samples`
 * - orphaned files in `filesDir` that have no corresponding row in `files`
 *
 * Never touches user documents, contexts, meetings, meeting_events, or evidence_reviews.
 */
export async function runRetentionCleanup(
  db: Pick<Db, 'query'>,
  now: Date,
  options?: RetentionCleanupOptions,
): Promise<RetentionCleanupResult> {
  const days = Math.max(1, Math.floor(options?.retentionDays ?? DEFAULT_RETENTION_DAYS));
  const cutoff = new Date(now.getTime() - days * 86_400_000);

  const loginRes = await db.query('delete from login_codes where expires_at <= $1', [now]);
  const handoffRes = await db.query('delete from desktop_auth_handoffs where expires_at <= $1', [cutoff]);
  const latencyRes = await db.query('delete from latency_samples where at < $1', [cutoff]);
  const opsCutoff = new Date(now.getTime() - Math.max(days, 7) * 86_400_000);
  const reservationCutoff = new Date(now.getTime() - Math.max(days, 30) * 86_400_000);
  await db.query('delete from desktop_session_operations where created_at < $1', [opsCutoff]);
  await db.query("delete from usage_reservations where state in ('settled', 'released') and updated_at < $1", [reservationCutoff]);
  await db.query('delete from practice_worker_heartbeats where last_poll_at < $1', [opsCutoff]);

  let orphanFilesDeleted = 0;
  let orphanDirsDeleted = 0;

  if (options?.filesDir) {
    const cleaned = await purgeOrphanFiles(db, options.filesDir, cutoff.getTime());
    orphanFilesDeleted = cleaned.orphanFilesDeleted;
    orphanDirsDeleted = cleaned.orphanDirsDeleted;
  }

  return {
    loginCodesDeleted: loginRes.rowCount ?? 0,
    authHandoffsDeleted: handoffRes.rowCount ?? 0,
    latencySamplesDeleted: latencyRes.rowCount ?? 0,
    orphanFilesDeleted,
    orphanDirsDeleted,
  };
}

async function purgeOrphanFiles(
  db: Pick<Db, 'query'>,
  filesDir: string,
  cutoffMs: number,
): Promise<{ orphanFilesDeleted: number; orphanDirsDeleted: number }> {
  let orphanFilesDeleted = 0;
  let orphanDirsDeleted = 0;

  let topEntries;
  try {
    topEntries = await readdir(filesDir, { withFileTypes: true });
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { orphanFilesDeleted, orphanDirsDeleted };
    }
    throw err;
  }

  for (const entry of topEntries) {
    if (!entry.isDirectory() || !isUuid(entry.name)) continue;
    const meetingDir = join(filesDir, entry.name);
    let children;
    try {
      children = await readdir(meetingDir, { withFileTypes: true });
    } catch {
      continue;
    }

    const oldKeys: { key: string; fullPath: string }[] = [];
    for (const child of children) {
      if (!child.isFile()) continue;
      const fullPath = join(meetingDir, child.name);
      try {
        const info = await stat(fullPath);
        if (info.mtimeMs < cutoffMs) {
          oldKeys.push({ key: `${entry.name}/${child.name}`, fullPath });
        }
      } catch {
        continue;
      }
    }

    if (oldKeys.length > 0) {
      const { rows } = await db.query<{ key: string }>(
        'select key from files where key = any($1::text[])',
        [oldKeys.map((item) => item.key)],
      );
      const tracked = new Set(rows.map((row) => row.key));
      for (const item of oldKeys) {
        if (tracked.has(item.key)) continue;
        await rm(item.fullPath, { force: true });
        orphanFilesDeleted += 1;
      }
    }

    // Remove empty UUID directory only if it is older than cutoff and has no tracked rows.
    try {
      const remaining = await readdir(meetingDir);
      if (remaining.length === 0) {
        const dirInfo = await stat(meetingDir);
        if (dirInfo.mtimeMs < cutoffMs) {
          const { rows } = await db.query<{ key: string }>(
            'select key from files where meeting_id = $1 limit 1',
            [entry.name],
          );
          if (rows.length === 0) {
            await rmdir(meetingDir);
            orphanDirsDeleted += 1;
          }
        }
      }
    } catch {
      // Ignore races with concurrent uploads/deletes.
    }
  }

  return { orphanFilesDeleted, orphanDirsDeleted };
}

/** Closes active meetings silent for the configured time (reason silence); returns how many. */
export function runSilenceClose(db: Db, now: Date): Promise<number> {
  return closeSilent(db, now, cfg.silenceCloseMs);
}

export function runMedians(db: Db, now: Date): Promise<void> {
  return recomputeMedians(db, now);
}

export interface StartJobsOptions {
  db: Db;
  log: Logger;
  filesDir?: string;
  retentionDays?: number;
  embeddingProvider?: EmbeddingProvider;
  semanticIndexIntervalMs?: number;
  mediaRetentionDays?: number;
}

/** Starts the periodic jobs; a failure is logged (no payload text) and never stops the others or later runs. */
export function startJobs(a: StartJobsOptions): { stop(): Promise<void> } {
  const stop = new AbortController();
  const active = new Map<string, Promise<void>>();
  const provider = a.embeddingProvider?.enabled ? a.embeddingProvider : undefined;
  const retentionDays = a.retentionDays ?? cfg.retentionDays;
  const jobs: [string, number, (db: Db, now: Date) => Promise<unknown>][] = [
    ['cleanup', 10 * 60_000, runCleanup],
    ['retention', RETENTION_INTERVAL_MS, (db, now) => runRetentionCleanup(db, now, { retentionDays, filesDir: a.filesDir })],
    ['account-retention', RETENTION_INTERVAL_MS, (db, now) => runAccountRetention(db, now, a)],
    ['account-deletion', ACCOUNT_DELETION_INTERVAL_MS, async (db, now) => {
      if (await runAccountDeletion(db, now, a.filesDir, stop.signal) === 'retry') {
        a.log.warn({ job: 'account-deletion' }, 'account deletion scheduled for retry');
      }
    }],
    ['silence', 5 * 60_000, runSilenceClose],
    ['medians', 10 * 60_000, runMedians],
    [
      'documents',
      DOCUMENT_INDEX_INTERVAL_MS,
      (db) => indexNextDocument(db, stop.signal, provider ? { semanticModelKey: provider.modelKey } : undefined),
    ],
  ];
  const policy = commercialPolicy(a.db);
  if (policy.mode === 'commercial') jobs.push(['usage', 30_000, reconcileUsage]);
  if (policy.billingEnabled) {
    const gateway = createYooKassa({ shopId: policy.shopId, shopSecret: policy.shopSecret, signal: stop.signal });
    jobs.push(['billing', 30_000, db => reconcileBilling({ db, policy, provider: gateway })]);
  }
  if (provider) {
    const intervalMs = Math.max(100, a.semanticIndexIntervalMs ?? SEMANTIC_INDEX_INTERVAL_MS);
    jobs.push(['semantic-documents', intervalMs, (db) => indexNextSemanticDocument(db, provider, stop.signal)]);
  }
  const filesDir = a.filesDir;
  if (filesDir !== undefined) jobs.push(['history-file-cleanup', 5_000, (db) => purgeDeletedHistoryFiles(db, filesDir)]);
  const timers = jobs.map(([job, every, run]) => {
    const timer = setInterval(() => {
      if (stop.signal.aborted || active.has(job)) return;
      const task = run(a.db, new Date())
        .catch((e: unknown) => {
          if (!stop.signal.aborted) a.log.error({ job, err: e instanceof Error ? e.name : 'error' }, 'background job failed');
        })
        .then(() => { active.delete(job); });
      active.set(job, task);
    }, every);
    timer.unref();
    return timer;
  });
  return {
    async stop() {
      stop.abort();
      timers.forEach(clearInterval);
      await Promise.allSettled(active.values());
    },
  };
}
