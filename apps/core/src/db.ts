import pg from 'pg';

export type Db = pg.Pool;

/** Pool whose connections use `schema` as search_path (when given). */
export function createDb(url: string, schema?: string): Db {
  return new pg.Pool({
    connectionString: url,
    ...(schema ? { options: `-c search_path=${schema}` } : {}),
  });
}
