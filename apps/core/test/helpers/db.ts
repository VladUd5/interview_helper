import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { createDb, type Db } from '../../src/db.js';
import { migrate } from '../../src/migrate.js';

export const TEST_URL = process.env.TEST_DATABASE_URL ?? 'postgres://ia:ia@127.0.0.1:54329/ia';

/** Fresh schema t_<random> with migrations applied; drop() removes it. */
export async function testDb(): Promise<{ db: Db; drop(): Promise<void> }> {
  const schema = `t_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: TEST_URL });
  await admin.connect();
  try {
    await admin.query(`create schema ${schema}`);
  } finally {
    await admin.end();
  }
  const db = createDb(TEST_URL, schema);
  await migrate(db);
  return {
    db,
    async drop() {
      await db.end();
      const c = new pg.Client({ connectionString: TEST_URL });
      await c.connect();
      try {
        await c.query(`drop schema ${schema} cascade`);
      } finally {
        await c.end();
      }
    },
  };
}

const uuids = new Map<string, string>();
/** Stable uuid for a label such as 'u1'. */
export const userIdOf = (label: string): string => {
  let id = uuids.get(label);
  if (!id) uuids.set(label, (id = randomUUID()));
  return id;
};

export async function insertUser(db: Db, label: string): Promise<string> {
  const id = userIdOf(label);
  await db.query('insert into users (id, email) values ($1, $2)', [id, `${label}@example.com`]);
  return id;
}

export async function insertContext(db: Db, label: string): Promise<string> {
  const id = randomUUID();
  await db.query('insert into contexts (id, user_id) values ($1, $2)', [id, userIdOf(label)]);
  return id;
}
