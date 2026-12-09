import type { Logger } from 'pino';
import type { Db } from './db.js';
import { loadCoreConfig } from './config.js';
import { closeSilent } from './meetings.js';
import { recomputeMedians } from './latency.js';
import { indexNextDocument, indexNextSemanticDocument } from './documents.js';
import type { EmbeddingProvider } from './embedding-provider.js';
import { purgeDeletedHistoryFiles } from './files.js';

const cfg = loadCoreConfig({});
const DOCUMENT_INDEX_INTERVAL_MS = 1_000;
const SEMANTIC_INDEX_INTERVAL_MS = 1_500;

/** Deletes expired login codes; returns how many. */
export async function runCleanup(db: Db, now: Date): Promise<number> {
  const { rowCount } = await db.query('delete from login_codes where expires_at <= $1', [now]);
  return rowCount ?? 0;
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
  embeddingProvider?: EmbeddingProvider;
  semanticIndexIntervalMs?: number;
}

/** Starts the periodic jobs; a failure is logged (no payload text) and never stops the others or later runs. */
export function startJobs(a: StartJobsOptions): { stop(): Promise<void> } {
  const stop = new AbortController();
  const active = new Map<string, Promise<void>>();
  const provider = a.embeddingProvider?.enabled ? a.embeddingProvider : undefined;
  const jobs: [string, number, (db: Db, now: Date) => Promise<unknown>][] = [
    ['cleanup', 10 * 60_000, runCleanup],
    ['silence', 5 * 60_000, runSilenceClose],
    ['medians', 10 * 60_000, runMedians],
    [
      'documents',
      DOCUMENT_INDEX_INTERVAL_MS,
      (db) => indexNextDocument(db, stop.signal, provider ? { semanticModelKey: provider.modelKey } : undefined),
    ],
  ];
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
