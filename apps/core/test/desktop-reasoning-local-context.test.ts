import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { generateKeyPair, type UserDto } from '@ia/shared';
import type { Db } from '../src/db.js';
import { parseCatalog, syncCatalog } from '../src/catalog.js';
import { createSigner } from '../src/auth/tokens.js';
import { createCoreApp } from '../src/http.js';
import { loadCoreConfig } from '../src/config.js';
import { getContext, listContexts } from '../src/contexts.js';
import { buildSnapshot } from '../src/snapshot.js';
import { captureLog } from './helpers/log.js';
import { insertContext, insertUser, testDb } from './helpers/db.js';

const devCatalog = parseCatalog(readFileSync('config/catalog.dev.yaml', 'utf8'));

describe('desktop reasoning settings and local contexts', () => {
  let db: Db;
  let drop: () => Promise<void>;
  let app: ReturnType<typeof createCoreApp>;
  let userId: string;
  let token: string;
  let n = 0;

  beforeAll(async () => {
    ({ db, drop } = await testDb());
    const signer = await createSigner((await generateKeyPair()).privatePem);
    app = createCoreApp({
      db,
      signer,
      config: loadCoreConfig({}),
      mailer: { sendCode: async () => { throw new Error('No mail'); } },
      log: captureLog([]),
    });
  });

  afterAll(async () => {
    await app?.close();
    await drop();
  });

  beforeEach(async () => {
    await db.query('delete from contexts');
    await db.query('delete from user_settings');
    await db.query('delete from allowed_emails');
    await db.query('delete from users');
    await syncCatalog(db, devCatalog);
    await db.query('update catalog_models set enabled = true');

    const label = `reason-${++n}`;
    userId = await insertUser(db, label);
    await insertContext(db, label);
    const { rows: [userRow] } = await db.query<{ email: string }>('select email from users where id = $1', [userId]);
    await db.query('insert into allowed_emails (email) values ($1) on conflict do nothing', [userRow!.email]);
    const signer = await createSigner((await generateKeyPair()).privatePem);
    await app.close();
    app = createCoreApp({
      db,
      signer,
      config: loadCoreConfig({}),
      mailer: { sendCode: async () => { throw new Error('No mail'); } },
      log: captureLog([]),
    });
    const dto: UserDto = {
      id: userId,
      email: userRow!.email,
      role: 'user',
      createdAt: '2026-12-01T00:00:00.000Z',
    };
    token = await signer.sign(dto);
  });

  const putReasoning = (payload: object) =>
    app.inject({
      method: 'PUT',
      url: '/desktop/v1/settings/reasoning',
      headers: { authorization: `Bearer ${token}` },
      payload,
    });

  const postLocalContext = (payload: object) =>
    app.inject({
      method: 'POST',
      url: '/desktop/v1/contexts/local',
      headers: { authorization: `Bearer ${token}` },
      payload,
    });

  it('switches reasoning effort low -> medium -> off -> null via PUT /desktop/v1/settings/reasoning', async () => {
    const resLow = await putReasoning({ kind: 'text', effort: 'low' });
    expect(resLow.statusCode).toBe(200);
    expect(resLow.json().reasoningChoices).toEqual({ fast: null, text: 'low', vision: null });
    expect((await buildSnapshot(db, userId, 'm-low')).models.text.primary.reasoning).toBe('low');

    const resMed = await putReasoning({ kind: 'text', effort: 'medium' });
    expect(resMed.statusCode).toBe(200);
    expect(resMed.json().reasoningChoices).toEqual({ fast: null, text: 'medium', vision: null });
    expect((await buildSnapshot(db, userId, 'm-med')).models.text.primary.reasoning).toBe('medium');

    const resOff = await putReasoning({ kind: 'text', effort: 'off' });
    expect(resOff.statusCode).toBe(200);
    expect(resOff.json().reasoningChoices).toEqual({ fast: null, text: 'off', vision: null });
    expect((await buildSnapshot(db, userId, 'm-off')).models.text.primary.reasoning).toBe('off');

    const resNull = await putReasoning({ kind: 'text', effort: null });
    expect(resNull.statusCode).toBe(200);
    expect(resNull.json().reasoningChoices).toEqual({ fast: null, text: null, vision: null });
    expect((await buildSnapshot(db, userId, 'm-null')).models.text.primary.reasoning).toBe('medium');

    expect((await putReasoning({ kind: 'text', effort: 'high' })).statusCode).toBe(400);
    expect((await putReasoning({ kind: 'speech', effort: 'low' })).statusCode).toBe(400);
  });

  it('creates, activates and updates local context in place via POST /desktop/v1/contexts/local', async () => {
    const first = await postLocalContext({ title: 'notes.md', text: 'Первый локальный контекст' });
    expect(first.statusCode).toBe(200);
    const firstBody = first.json<{ context: { title: string | null; revision: string }; contexts: { id: string; title: string; active: boolean }[] }>();
    expect(firstBody.context.title).toBe('notes.md');
    expect(firstBody.contexts.filter((c) => c.active)).toHaveLength(1);
    expect(firstBody.contexts.find((c) => c.active)?.title).toBe('notes.md');
    expect((await getContext(db, userId)).text).toBe('Первый локальный контекст');

    const second = await postLocalContext({ title: 'updated.txt', text: 'Обновлённый локальный контекст' });
    expect(second.statusCode).toBe(200);
    const secondBody = second.json<{ context: { title: string | null; revision: string }; contexts: { id: string; title: string; active: boolean }[] }>();
    expect(secondBody.context.title).toBe('updated.txt');
    expect(secondBody.context.revision).not.toBe(firstBody.context.revision);
    expect((await getContext(db, userId)).text).toBe('Обновлённый локальный контекст');

    const all = await listContexts(db, userId);
    expect(all).toHaveLength(2);

    const tooLong = await postLocalContext({ title: 'big.txt', text: 'x'.repeat(20_001) });
    expect(tooLong.statusCode).toBe(400);
  });
});
