import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import pino, { type Logger } from 'pino';
import { loadCoreConfig, type CoreConfig } from './config.js';
import { createDb, type Db } from './db.js';
import { migrate } from './migrate.js';
import { createSigner } from './auth/tokens.js';
import { createMailer } from './auth/mailer.js';
import { createCoreApp } from './http.js';
import { startJobs } from './jobs.js';
import { createEmbeddingProvider, type EmbeddingProvider } from './embedding-provider.js';
import { defaultQueryVectorCache } from './document-retrieval.js';
import { validateCommercialCatalog } from './entitlements.js';

const TEST_PROVIDERS = new Set(['fake', 'codex-local']);
const REQUIRED_DEFAULT_KINDS = [
  ['speech', 'speech'],
  ['text', 'text'],
  ['vision', 'vision'],
] as const;

interface StartupDefaultRow {
  name: string;
  model_key: string;
  kind: string | null;
  provider: string | null;
  model: string | null;
  enabled: boolean | null;
  features: string[] | null;
}

/**
 * Validates active catalog defaults at startup without ever auto-overwriting operator state.
 * In production (or when strictProductionCatalog is enabled), refuses startup if required defaults
 * are missing, disabled, use test providers, or violate the expected speech provider contract
 * (defaulting to Nexara 80ms with no other enabled speech profile).
 */
export async function validateStartupCatalog(
  db: Pick<Db, 'query'>,
  config: Pick<CoreConfig, 'nodeEnv' | 'strictProductionCatalog' | 'expectedSpeechProvider'>,
  log?: Pick<Logger, 'warn'>,
): Promise<void> {
  const strict = config.nodeEnv === 'production' || config.strictProductionCatalog;
  const { rows } = await db.query<StartupDefaultRow>(
    `select a.name, a.model_key, m.kind, m.provider, m.model, m.enabled, m.features
     from app_defaults a
     left join catalog_models m on m.key = a.model_key`,
  );

  if (rows.length === 0) {
    if (!strict) {
      log?.warn('app_defaults is empty, meetings cannot open until a catalog is synced');
      return;
    }
    throw new Error('Production startup refused: app_defaults is empty; sync a validated catalog first');
  }

  const byName = new Map(rows.map((row) => [row.name, row]));
  const violations: string[] = [];

  for (const [defaultName, expectedKind] of REQUIRED_DEFAULT_KINDS) {
    const entry = byName.get(defaultName);
    if (!entry) {
      violations.push(`missing required default "${defaultName}"`);
      continue;
    }
    if (!entry.kind || entry.enabled !== true) {
      violations.push(`default "${defaultName}" (${entry.model_key}) is missing or disabled`);
      continue;
    }
    if (entry.kind !== expectedKind) {
      violations.push(`default "${defaultName}" (${entry.model_key}) has invalid kind "${entry.kind}"`);
      continue;
    }
    if (!entry.provider || TEST_PROVIDERS.has(entry.provider)) {
      violations.push(`default "${defaultName}" (${entry.model_key}) uses disallowed test provider "${entry.provider ?? 'unknown'}"`);
    }
  }

  const fastEntry = byName.get('fast');
  if (fastEntry && (fastEntry.enabled !== true || fastEntry.kind !== 'text' || !fastEntry.provider || TEST_PROVIDERS.has(fastEntry.provider))) {
    violations.push(`default "fast" (${fastEntry.model_key}) is invalid or disabled`);
  }

  if (strict) {
    const expectedSpeechProvider = config.expectedSpeechProvider?.trim() || 'nexara';
    if (TEST_PROVIDERS.has(expectedSpeechProvider)) {
      violations.push(`EXPECTED_SPEECH_PROVIDER "${expectedSpeechProvider}" is not allowed in production`);
    } else {
      const speech = byName.get('speech');
      if (speech && speech.enabled === true && speech.kind === 'speech') {
        if (speech.provider !== expectedSpeechProvider) {
          violations.push(`speech default provider "${speech.provider}" does not match required "${expectedSpeechProvider}"`);
        }
        if (expectedSpeechProvider === 'nexara') {
          if (speech.model_key !== 'nexara-realtime' || speech.model !== 'nexara-realtime') {
            violations.push(`Nexara speech default must be "nexara-realtime" (got "${speech.model_key}")`);
          }
          const features = Array.isArray(speech.features) ? speech.features : [];
          if (!features.includes('fixed-delay-80ms')) {
            violations.push('Nexara speech default must include feature "fixed-delay-80ms"');
          }
          const { rows: enabledSpeech } = await db.query<{ key: string }>(
            `select key from catalog_models where kind = 'speech' and enabled = true order by key`,
          );
          const extraSpeech = enabledSpeech.map((r) => r.key).filter((k) => k !== 'nexara-realtime');
          if (extraSpeech.length > 0) {
            violations.push(`extra enabled speech profiles are forbidden with Nexara (${extraSpeech.join(', ')})`);
          }
        }
      }
    }
  }

  if (violations.length > 0) {
    const summary = violations.join('; ');
    if (!strict) {
      log?.warn({ count: violations.length }, `startup catalog check reported non-production warnings: ${summary}`);
      return;
    }
    throw new Error(`Production startup refused due to invalid catalog defaults: ${summary}`);
  }
}

async function runMain(): Promise<void> {
  const config = loadCoreConfig();
  const log = pino({ level: process.env.LOG_LEVEL ?? 'info' });

  if (!config.nodeSecret) throw new Error('NODE_SECRET is not set');
  if (!config.jwtPrivateKey) throw new Error('JWT_PRIVATE_KEY is not set');

  const db = createDb(
    config.databaseUrl,
    undefined,
    (code) => log.warn({ code }, 'idle database connection failed'),
    {
      max: config.dbPoolMax,
      idleTimeoutMillis: config.dbIdleTimeoutMs,
      connectionTimeoutMillis: config.dbConnectionTimeoutMs,
      statementTimeoutMs: config.dbStatementTimeoutMs,
    },
  );
  let embeddingProvider: EmbeddingProvider | undefined;
  try {
    await migrate(db);
    await validateStartupCatalog(db, config, log);
    await validateCommercialCatalog(db, config.commercial);

    // Server-only embedding transport; disabled by default unless RAG_EMBEDDING_ENABLED=true.
    embeddingProvider = createEmbeddingProvider(config.embedding);

    // JWT_PRIVATE_KEY is either the PEM itself or the path of a PEM file.
    const pem = config.jwtPrivateKey.includes('BEGIN') ? config.jwtPrivateKey : readFileSync(config.jwtPrivateKey, 'utf8');
    const signer = await createSigner(pem);
    const mailer = createMailer({ smtpUrl: config.smtpUrl, from: config.mailFrom, production: config.nodeEnv === 'production', log });
    const app = createCoreApp({ db, signer, mailer, config, log, embeddingProvider });

    await app.listen({ port: config.port, host: '0.0.0.0' });
    const jobs = startJobs({ db, log, filesDir: config.filesDir, retentionDays: config.retentionDays, embeddingProvider });

    let stopping = false;
    async function stop(): Promise<void> {
      if (stopping) return;
      stopping = true;
      embeddingProvider?.close();
      defaultQueryVectorCache.clearAll();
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
  } catch (error) {
    embeddingProvider?.close();
    defaultQueryVectorCache.clearAll();
    await db.end().catch(() => undefined);
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runMain();
}
