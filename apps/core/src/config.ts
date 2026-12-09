import {
  EMBEDDING_MODEL_ID,
  GETAPI_RU_EMBEDDINGS_URL,
  loadEmbeddingConfig,
  type EmbeddingConfig,
} from './embedding-provider.js';
import { DEFAULT_DESKTOP_SEMANTIC_BUDGET_MS } from './document-retrieval.js';
import {
  DEFAULT_REVIEW_WORKER_HEARTBEAT_TTL_SECONDS,
  MAX_REVIEW_WORKER_HEARTBEAT_TTL_SECONDS,
} from './review-worker-health.js';

export interface CoreConfig {
  port: number;
  databaseUrl: string;
  nodeSecret: string;
  reviewWorkerSecret?: string;
  reviewWorkerHeartbeatTtlMs: number;
  jwtPrivateKey: string;
  smtpUrl: string;
  mailFrom: string;
  filesDir: string;
  devFixedCode: string | undefined;
  nodeEnv: string;
  strictProductionCatalog: boolean;
  expectedSpeechProvider?: string;
  targetCatalogFile?: string;
  embedding: EmbeddingConfig;
  ragEmbeddingEnabled: boolean;
  ragEmbeddingApiKey: string;
  ragEmbeddingBaseUrl: string;
  ragEmbeddingModel: string;
  ragEmbeddingMaxConcurrency: number;
  ragEmbeddingDailyTokenCap: number;
  ragEmbeddingDailyRequestCap: number;
  ragEmbeddingQueryTimeoutMs: number;
  codeLength: number;
  codeTtlMs: number;
  codeAttempts: number;
  resendMs: number;
  tokenTtlMs: number;
  silenceCloseMs: number;
  medianWindowMs: number;
  transportMeasurementMs: number;
  activeSessionCacheTtlMs: number;
}

const str = (env: NodeJS.ProcessEnv, name: string, def: string): string => {
  const raw = env[name]?.trim();
  return raw ? raw : def;
};

const parseBool = (value: string | undefined): boolean => {
  const normalized = value?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
};

const parseIntBound = (value: string | undefined, fallback: number, min: number, max: number): number => {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value.trim());
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
};

function resolveEmbeddingConfig(env: NodeJS.ProcessEnv): EmbeddingConfig {
  const normalizedEnv: NodeJS.ProcessEnv = { ...env };
  const rawUrl = env.RAG_EMBEDDING_LOOPBACK_URL?.trim()
    || env.RAG_EMBEDDING_BASE_URL?.trim()
    || env.RAG_EMBEDDING_URL?.trim();
  if (rawUrl) {
    if (rawUrl === GETAPI_RU_EMBEDDINGS_URL) {
      if (!normalizedEnv.RAG_EMBEDDING_ROUTE?.trim()) {
        normalizedEnv.RAG_EMBEDDING_ROUTE = 'getapi-ru';
      }
    } else {
      if (!normalizedEnv.RAG_EMBEDDING_ROUTE?.trim()) {
        normalizedEnv.RAG_EMBEDDING_ROUTE = 'loopback';
      }
      if (!normalizedEnv.RAG_EMBEDDING_LOOPBACK_URL?.trim()) {
        normalizedEnv.RAG_EMBEDDING_LOOPBACK_URL = rawUrl;
      }
    }
  }
  if (!normalizedEnv.RAG_EMBEDDING_MAX_TOKENS_PER_DAY?.trim() && env.RAG_EMBEDDING_DAILY_TOKEN_CAP?.trim()) {
    normalizedEnv.RAG_EMBEDDING_MAX_TOKENS_PER_DAY = env.RAG_EMBEDDING_DAILY_TOKEN_CAP;
  }
  if (!normalizedEnv.RAG_EMBEDDING_MAX_REQUESTS_PER_DAY?.trim() && env.RAG_EMBEDDING_DAILY_REQUEST_CAP?.trim()) {
    normalizedEnv.RAG_EMBEDDING_MAX_REQUESTS_PER_DAY = env.RAG_EMBEDDING_DAILY_REQUEST_CAP;
  }
  const base = loadEmbeddingConfig(normalizedEnv);
  const configuredModel = env.RAG_EMBEDDING_MODEL?.trim();
  if (configuredModel && configuredModel !== base.model) {
    return {
      ...base,
      model: configuredModel,
      modelKey: `${base.route}:${configuredModel}:${base.dimensions}`,
    };
  }
  return base;
}

export function loadCoreConfig(env: NodeJS.ProcessEnv = process.env): CoreConfig {
  const port = Number(env.PORT);
  const nodeEnv = str(env, 'NODE_ENV', 'development');
  const fixed = env.DEV_FIXED_CODE?.trim();
  const embedding = resolveEmbeddingConfig(env);
  const ragEmbeddingBaseUrl = embedding.route === 'loopback' && embedding.loopbackUrl
    ? embedding.loopbackUrl
    : GETAPI_RU_EMBEDDINGS_URL;
  const ragEmbeddingQueryTimeoutMs = parseIntBound(
    env.RAG_EMBEDDING_QUERY_TIMEOUT_MS,
    DEFAULT_DESKTOP_SEMANTIC_BUDGET_MS,
    15,
    10_000,
  );
  const reviewWorkerHeartbeatTtlMs = parseIntBound(
    env.REVIEW_WORKER_HEARTBEAT_TTL_MS,
    DEFAULT_REVIEW_WORKER_HEARTBEAT_TTL_SECONDS * 1_000,
    1_000,
    MAX_REVIEW_WORKER_HEARTBEAT_TTL_SECONDS * 1_000,
  );
  const strictProductionCatalog = nodeEnv === 'production'
    ? true
    : parseBool(env.STRICT_PRODUCTION_CATALOG);
  const expectedSpeechProvider = env.EXPECTED_SPEECH_PROVIDER?.trim() || undefined;
  const targetCatalogFile = env.TARGET_CATALOG_FILE?.trim() || undefined;
  return {
    port: env.PORT?.trim() && Number.isFinite(port) ? port : 8090,
    databaseUrl: str(env, 'DATABASE_URL', 'postgres://ia:ia@127.0.0.1:54329/ia'),
    nodeSecret: str(env, 'NODE_SECRET', ''),
    reviewWorkerSecret: str(env, 'REVIEW_WORKER_SECRET', ''),
    reviewWorkerHeartbeatTtlMs,
    jwtPrivateKey: str(env, 'JWT_PRIVATE_KEY', ''),
    smtpUrl: str(env, 'SMTP_URL', ''),
    mailFrom: str(env, 'MAIL_FROM', ''),
    filesDir: str(env, 'FILES_DIR', './data/files'),
    devFixedCode: nodeEnv !== 'production' && fixed ? fixed : undefined,
    nodeEnv,
    strictProductionCatalog,
    expectedSpeechProvider,
    targetCatalogFile,
    embedding,
    ragEmbeddingEnabled: embedding.enabled,
    ragEmbeddingApiKey: embedding.apiKey,
    ragEmbeddingBaseUrl,
    ragEmbeddingModel: embedding.model || EMBEDDING_MODEL_ID,
    ragEmbeddingMaxConcurrency: embedding.maxConcurrency,
    ragEmbeddingDailyTokenCap: embedding.maxTokensPerDay,
    ragEmbeddingDailyRequestCap: embedding.maxRequestsPerDay,
    ragEmbeddingQueryTimeoutMs,
    codeLength: 6,
    codeTtlMs: 10 * 60_000,
    codeAttempts: 5,
    resendMs: 60_000,
    tokenTtlMs: 10 * 86_400_000,
    silenceCloseMs: 2 * 3_600_000,
    medianWindowMs: 24 * 3_600_000,
    transportMeasurementMs: Math.max(1000, Math.min(24 * 3_600_000, Number(env.TRANSPORT_MEASUREMENT_MS) || 60_000)),
    activeSessionCacheTtlMs: (() => {
      const raw = env.ACTIVE_SESSION_CACHE_TTL_MS?.trim();
      if (raw !== undefined && raw !== '') {
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) return Math.max(0, Math.min(10_000, Math.floor(parsed)));
      }
      return nodeEnv === 'production' ? 3_000 : 0;
    })(),
  };
}

// Worker-only policy. The lease outlasts the adapter deadline and DB statement timeout.
export const applicationWorkerPolicy = {
  pollMs: 500,
  leaseMs: 30_000,
  callTimeoutMs: 5_000,
  retryBaseMs: 1_000,
  maxSubmissions: 3,
  reconcileDelayMs: 2_000,
  maxReconciliations: 3,
  dbTimeoutMs: 8_000,
};
