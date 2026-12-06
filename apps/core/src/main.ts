import { readFileSync } from 'node:fs';
import pino from 'pino';
import { loadCoreConfig } from './config.js';
import { createDb } from './db.js';
import { migrate } from './migrate.js';
import { createSigner } from './auth/tokens.js';
import { createMailer } from './auth/mailer.js';
import { createCoreApp } from './http.js';
import { startJobs } from './jobs.js';

const config = loadCoreConfig();
const log = pino({ level: process.env.LOG_LEVEL ?? 'info' });

if (!config.nodeSecret) throw new Error('NODE_SECRET is not set');
if (!config.jwtPrivateKey) throw new Error('JWT_PRIVATE_KEY is not set');

const db = createDb(config.databaseUrl, undefined, (code) => log.warn({ code }, 'idle database connection failed'));
await migrate(db);
const { rowCount: defaultsCount } = await db.query('select 1 from app_defaults');
if (!defaultsCount) log.warn('app_defaults is empty, meetings cannot open until a catalog is synced');

// JWT_PRIVATE_KEY is either the PEM itself or the path of a PEM file.
const pem = config.jwtPrivateKey.includes('BEGIN') ? config.jwtPrivateKey : readFileSync(config.jwtPrivateKey, 'utf8');
const signer = await createSigner(pem);
const mailer = createMailer({ smtpUrl: config.smtpUrl, from: config.mailFrom, production: config.nodeEnv === 'production', log });
const app = createCoreApp({ db, signer, mailer, config, log });

await app.listen({ port: config.port, host: '0.0.0.0' });
const jobs = startJobs({ db, log, filesDir: config.filesDir });

let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  const stoppedJobs = jobs.stop();
  try {
    await app.close();
  } finally {
    await stoppedJobs;
    await db.end().catch(() => undefined);
    process.exit(0);
  }
}
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
