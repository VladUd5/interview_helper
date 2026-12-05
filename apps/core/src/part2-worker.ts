import { setTimeout as delay } from 'node:timers/promises';
import pino from 'pino';
import { loadCoreConfig } from './config.js';
import { createDb, type Db } from './db.js';
import { indexNextDocument } from './documents.js';
import { fakeReview, reviewNextMeeting } from './meeting-reviews.js';

const log = pino({ level: process.env.LOG_LEVEL ?? 'info' });
const stop = new AbortController();
process.once('SIGTERM', () => stop.abort());
process.once('SIGINT', () => stop.abort());
const db = createDb(loadCoreConfig().databaseUrl, undefined, (code) => log.warn({ code }, 'idle worker connection failed'));

async function poll(job: string, run: (db: Db, signal: AbortSignal) => Promise<boolean>) {
  while (!stop.signal.aborted) {
    try {
      if (await run(db, stop.signal)) continue;
    } catch {
      if (!stop.signal.aborted) log.error({ job }, 'background worker failed');
    }
    await delay(1_000, undefined, { signal: stop.signal }).catch(() => undefined);
  }
}

try {
  await Promise.all([
    poll('documents', indexNextDocument),
    poll('meeting-reviews', (pool, signal) => reviewNextMeeting(pool, fakeReview, signal)),
  ]);
} finally {
  await db.end();
}
