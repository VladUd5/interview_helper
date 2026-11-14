import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import pg from 'pg';
import { insertContext, insertUser, TEST_URL, testDb } from './helpers/db.js';

describe('migrate', () => {
  let db: Db;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    ({ db, drop } = await testDb());
  });
  afterAll(async () => {
    await drop();
  });

  it('миграции применяются один раз', async () => {
    const schema = `t_once_${Date.now()}`;
    const admin = new pg.Client({ connectionString: TEST_URL });
    await admin.connect();
    await admin.query(`create schema ${schema}`);
    const d = createDb(TEST_URL, schema);
    try {
      expect(await migrate(d)).toEqual(['001_init.sql']);
      expect(await migrate(d)).toEqual([]);
    } finally {
      await d.end();
      await admin.query(`drop schema ${schema} cascade`);
      await admin.end();
    }
  });

  it('созданы все таблицы', async () => {
    const { rows } = await db.query(
      'select table_name from information_schema.tables where table_schema = current_schema()',
    );
    expect(rows.map((r) => r.table_name).sort()).toEqual([
      'allowed_emails', 'app_defaults', 'catalog_models', 'contexts',
      'files', 'latency_samples', 'login_codes', 'meeting_events', 'meetings', 'schema_migrations', 'user_settings', 'users',
    ]);
  });

  it('у пользователя не может быть двух активных контекстов', async () => {
    await insertUser(db, 'u1');
    await insertContext(db, 'u1');
    await expect(insertContext(db, 'u1')).rejects.toThrow(/contexts_one_active/);
  });
});
