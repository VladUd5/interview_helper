import pg from 'pg';

export type Db = pg.Pool;

export interface DbPoolOptions {
  max?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
  statementTimeoutMs?: number;
}

export interface DbPoolStats {
  total: number;
  idle: number;
  waiting: number;
}

export const DEFAULT_DB_POOL_OPTIONS: Required<DbPoolOptions> = {
  max: 15,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  statementTimeoutMs: 15_000,
};

/**
 * Pool whose connections use `schema` as search_path (when given).
 * An idle connection that fails emits 'error' on the pool; without a listener that would crash the process,
 * so one is always attached and passes only the error code to `onError`.
 */
export function createDb(
  url: string,
  schema?: string,
  onError?: (code: string | undefined) => void,
  poolOptions?: DbPoolOptions,
): Db {
  const max = poolOptions?.max ?? DEFAULT_DB_POOL_OPTIONS.max;
  const idleTimeoutMillis = poolOptions?.idleTimeoutMillis ?? DEFAULT_DB_POOL_OPTIONS.idleTimeoutMillis;
  const connectionTimeoutMillis = poolOptions?.connectionTimeoutMillis ?? DEFAULT_DB_POOL_OPTIONS.connectionTimeoutMillis;
  const statementTimeoutMs = poolOptions?.statementTimeoutMs ?? DEFAULT_DB_POOL_OPTIONS.statementTimeoutMs;

  const pool = new pg.Pool({
    connectionString: url,
    max,
    idleTimeoutMillis,
    connectionTimeoutMillis,
    statement_timeout: statementTimeoutMs,
    ...(schema ? { options: `-c search_path=${schema}` } : {}),
  });
  pool.on('error', (e: Error & { code?: string }) => onError?.(e.code));
  pool.on('connect', (client) => {
    client.on('error', (e: Error & { code?: string }) => onError?.(e.code));
  });
  return pool;
}

export function readDbPoolStats(db: Db): DbPoolStats {
  return {
    total: db.totalCount,
    idle: db.idleCount,
    waiting: db.waitingCount,
  };
}
