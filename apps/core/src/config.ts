export interface CoreConfig {
  port: number;
  databaseUrl: string;
  nodeSecret: string;
  reviewWorkerSecret?: string;
  jwtPrivateKey: string;
  smtpUrl: string;
  mailFrom: string;
  filesDir: string;
  devFixedCode: string | undefined;
  nodeEnv: string;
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

export function loadCoreConfig(env: NodeJS.ProcessEnv = process.env): CoreConfig {
  const port = Number(env.PORT);
  const nodeEnv = str(env, 'NODE_ENV', 'development');
  const fixed = env.DEV_FIXED_CODE?.trim();
  return {
    port: env.PORT?.trim() && Number.isFinite(port) ? port : 8090,
    databaseUrl: str(env, 'DATABASE_URL', 'postgres://ia:ia@127.0.0.1:54329/ia'),
    nodeSecret: str(env, 'NODE_SECRET', ''),
    reviewWorkerSecret: str(env, 'REVIEW_WORKER_SECRET', ''),
    jwtPrivateKey: str(env, 'JWT_PRIVATE_KEY', ''),
    smtpUrl: str(env, 'SMTP_URL', ''),
    mailFrom: str(env, 'MAIL_FROM', ''),
    filesDir: str(env, 'FILES_DIR', './data/files'),
    devFixedCode: nodeEnv !== 'production' && fixed ? fixed : undefined,
    nodeEnv,
    codeLength: 6,
    codeTtlMs: 10 * 60_000,
    codeAttempts: 5,
    resendMs: 60_000,
    tokenTtlMs: 30 * 86_400_000,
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
