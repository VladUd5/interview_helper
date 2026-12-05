import type { Logger } from 'pino';
import type { Db } from './db.js';
import { loadCoreConfig } from './config.js';
import { closeSilent } from './meetings.js';
import { recomputeMedians } from './latency.js';
import { purgeDeletedHistoryFiles } from './files.js';

const cfg = loadCoreConfig({});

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

/** Starts the periodic jobs; a failure is logged (no payload text) and never stops the others or later runs. */
export function startJobs(a: { db: Db; log: Logger; filesDir?: string }): { stop(): void } {
  const jobs: [string, number, (db: Db, now: Date) => Promise<unknown>][] = [
    ['cleanup', 10 * 60_000, runCleanup],
    ['silence', 5 * 60_000, runSilenceClose],
    ['medians', 10 * 60_000, runMedians],
  ];
  const filesDir = a.filesDir;
  if (filesDir !== undefined) jobs.push(['history-file-cleanup', 5_000, (db) => purgeDeletedHistoryFiles(db, filesDir)]);
  const timers = jobs.map(([job, every, run]) => {
    let running = false;
    const timer = setInterval(() => {
      if (running) return;
      running = true;
      run(a.db, new Date())
        .catch((e: unknown) => a.log.error({ job, err: e instanceof Error ? e.name : 'error' }, 'background job failed'))
        .finally(() => { running = false; });
    }, every);
    timer.unref();
    return timer;
  });
  return { stop: () => timers.forEach(clearInterval) };
}
