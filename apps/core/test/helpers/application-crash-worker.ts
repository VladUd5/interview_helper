import { createDb } from '../../src/db.js';
import { applicationWorkerPolicy } from '../../src/config.js';
import { fakePlatform } from '../../src/applications/adapters/fake.js';
import { processApplication } from '../../src/applications/worker.js';
import type { Platform } from '../../src/applications/adapters/platform.js';

const [schema, phase] = process.argv.slice(2);
const db = createDb(process.env.TEST_DATABASE_URL!, schema);
const barrier = () => new Promise<never>(() => { process.send?.('barrier'); });
const adapter: Platform = phase === 'before_acceptance' ? { submit: barrier } : fakePlatform(db, barrier);
try {
  await processApplication(db, adapter, { ...applicationWorkerPolicy, callTimeoutMs: 15_000 });
} finally {
  await db.end();
}
