import pino from 'pino';
import { applicationWorkerPolicy, loadCoreConfig } from './config.js';
import { fakePlatform } from './applications/adapters/fake.js';
import { createApplicationWorkerDb, runApplicationWorker } from './applications/worker.js';

const log = pino({ level: process.env.LOG_LEVEL ?? 'info' });
const stop = new AbortController();
process.once('SIGTERM', () => stop.abort());
process.once('SIGINT', () => stop.abort());

const db = createApplicationWorkerDb(loadCoreConfig().databaseUrl, applicationWorkerPolicy,
  () => log.warn('idle application worker connection failed'));

try {
  await runApplicationWorker(db, fakePlatform(db), stop.signal, applicationWorkerPolicy,
    () => log.error('application worker failed'));
} finally {
  await db.end();
}
