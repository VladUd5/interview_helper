import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import { applicationWorkerPolicy, loadCoreConfig } from './config.js';
import { fakePlatform } from './applications/adapters/fake.js';
import { createApplicationWorkerDb, runApplicationWorker } from './applications/worker.js';

export const DEMO_APPLICATION_WORKER_ENV = 'ENABLE_DEMO_APPLICATION_WORKER';

export function isDemoApplicationWorkerAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  const nodeEnv = env.NODE_ENV?.trim() || 'development';
  if (nodeEnv === 'production') return false;
  return env[DEMO_APPLICATION_WORKER_ENV]?.trim().toLowerCase() === 'true';
}

export function assertDemoApplicationWorkerAllowed(env: NodeJS.ProcessEnv = process.env): void {
  const nodeEnv = env.NODE_ENV?.trim() || 'development';
  if (nodeEnv === 'production') {
    throw new Error('Demo application worker with fakePlatform is disabled in production.');
  }
  if (env[DEMO_APPLICATION_WORKER_ENV]?.trim().toLowerCase() !== 'true') {
    throw new Error(
      `Demo application worker with fakePlatform requires ${DEMO_APPLICATION_WORKER_ENV}=true in a non-production environment.`,
    );
  }
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  const log = pino({ level: process.env.LOG_LEVEL ?? 'info' });
  let allowed = false;
  try {
    assertDemoApplicationWorkerAllowed(process.env);
    allowed = true;
  } catch (error) {
    log.error(
      { reason: error instanceof Error ? error.message : 'demo_worker_disabled' },
      'Refusing to start fake application worker',
    );
    process.exitCode = 1;
  }

  if (allowed) {
    const stop = new AbortController();
    const onSignal = () => stop.abort();
    process.once('SIGTERM', onSignal);
    process.once('SIGINT', onSignal);

    const db = createApplicationWorkerDb(
      loadCoreConfig().databaseUrl,
      applicationWorkerPolicy,
      () => log.warn('idle application worker connection failed'),
    );

    try {
      log.warn('Starting demo-only application worker with fakePlatform (simulated receipts only)');
      await runApplicationWorker(
        db,
        fakePlatform(db),
        stop.signal,
        applicationWorkerPolicy,
        () => log.error('application worker failed'),
      );
    } finally {
      process.off('SIGTERM', onSignal);
      process.off('SIGINT', onSignal);
      await db.end();
    }
  }
}
