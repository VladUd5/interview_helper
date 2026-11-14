import pg from 'pg';

export type Db = pg.Pool;

/**
 * Pool whose connections use `schema` as search_path (when given).
 * An idle connection that fails emits 'error' on the pool; without a listener that would crash the process,
 * so one is always attached and passes only the error code to `onError`.
 */
export function createDb(url: string, schema?: string, onError?: (code: string | undefined) => void): Db {
  const pool = new pg.Pool({
    connectionString: url,
    ...(schema ? { options: `-c search_path=${schema}` } : {}),
  });
  pool.on('error', (e: Error & { code?: string }) => onError?.(e.code));
  return pool;
}
