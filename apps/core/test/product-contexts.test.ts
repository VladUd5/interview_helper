import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { activateContext, createContext, deleteContext, getContext, listContexts, setContextTerms, updateContext } from '../src/contexts.js';
import { disallowEmail } from '../src/auth/codes.js';
import { FIXED_CODE, SECRET, startCoreApp } from './helpers/app.js';
import { newId } from './helpers/meetings.js';

const prefix = '/cabinet/api';
const csrf = { 'x-cabinet-request': '1' };
const alice = 'product-context-alice@example.test';
const bob = 'product-context-bob@example.test';

describe('FINAL-01: библиотека контекстов PostgreSQL', () => {
  let core: Awaited<ReturnType<typeof startCoreApp>>;
  beforeEach(async () => { core = await startCoreApp(); });
  afterEach(async () => { await core?.stop(); });

  async function login(email: string) {
    await core.allow(email);
    await core.app.inject({ method: 'POST', url: '/internal/auth/start', headers: { 'x-node-secret': SECRET }, payload: { email } });
    const response = await core.app.inject({ method: 'POST', url: prefix + '/auth/confirm', headers: csrf, payload: { email, code: FIXED_CODE } });
    expect(response.statusCode).toBe(200);
    return { userId: response.json().user.id as string, cookie: String(response.headers['set-cookie']).split(';')[0]! };
  }
  const input = (title: string, text = '', terms: string[] = []) => ({ title, text, terms });
  const req = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, cookie?: string, payload?: object, withCsrf = true) => core.app.inject({
    method, url: prefix + path, headers: { ...(cookie ? { cookie } : {}), ...(withCsrf ? csrf : {}) }, ...(payload === undefined ? {} : { payload }),
  });

  it('создаёт активный первый и неактивный следующий; обновляет title не затирая прочие fields; activation сериализована', async () => {
    const { userId } = await login(alice);
    const legacyId = (await core.db.query<{ id: string }>('select id from contexts where user_id=$1 and active', [userId])).rows[0]!.id;
    await core.db.query('update contexts set text=$2,terms=$3,fields=$4::jsonb where id=$1',
      [legacyId, 'legacy CV', ['SQL'], JSON.stringify({ legacy: 'keep' })]);
    const legacy = (await listContexts(core.db, userId))[0]!;
    expect(legacy).toMatchObject({ title: 'Контекст с сайта', text: 'legacy CV', terms: ['SQL'], active: true });
    const first = await createContext(core.db, userId, input('  Основной  ', 'Содержимое\u0000', [' Go ', 'PostgreSQL\u0000']));
    const second = await createContext(core.db, userId, input('Резюме B', 'B', ['Rust']));
    expect(first).toMatchObject({ title: 'Основной', text: 'Содержимое', terms: ['Go', 'PostgreSQL'], active: false });
    expect(second.active).toBe(false);
    await core.db.query("update contexts set fields=fields || '{\"custom\":\"preserve\"}'::jsonb where id=$1", [first.id]);
    const edited = await updateContext(core.db, userId, first.id, input('Обновлённый', 'New CV', ['C++']));
    expect(edited).toMatchObject({ title: 'Обновлённый', text: 'New CV', terms: ['C++'], active: false });
    expect((await core.db.query('select fields from contexts where id=$1', [first.id])).rows[0].fields).toEqual({ custom: 'preserve', title: 'Обновлённый' });
    expect((await core.db.query('select fields from contexts where id=$1', [legacyId])).rows[0].fields).toEqual({ legacy: 'keep' });

    await Promise.all([activateContext(core.db, userId, first.id), activateContext(core.db, userId, second.id)]);
    const rows = await listContexts(core.db, userId);
    expect(rows.filter((row) => row.active)).toHaveLength(1);
    expect((await core.db.query('select count(*)::int n from contexts where user_id=$1 and active', [userId])).rows[0].n).toBe(1);
    const chosen = rows.find((row) => row.active)!;
    expect(rows.find((row) => row.id === first.id)?.updatedAt).toBe(edited.updatedAt);
    expect(await getContext(core.db, userId)).toEqual({ text: chosen.text, terms: chosen.terms });
  });

  it('сохраняет старый контекст через setters и ограничивает удаление активного/последнего', async () => {
    const { userId, cookie } = await login(alice);
    const legacyId = (await core.db.query<{ id: string }>('select id from contexts where user_id=$1 and active', [userId])).rows[0]!.id;
    await core.db.query('update contexts set text=$2,terms=$3,fields=$4::jsonb where id=$1',
      [legacyId, 'Old text', ['old'], JSON.stringify({ title: 'old', custom: 7 })]);
    await setContextTerms(core.db, userId, ['  new\u0000term  ']);
    expect((await core.db.query('select text,terms,fields from contexts where id=$1', [legacyId])).rows[0]).toEqual({ text: 'Old text', terms: ['  newterm  '], fields: { title: 'old', custom: 7 } });
    const longTerm = 'a'.repeat(201);
    expect((await req('PUT', '/settings/context', cookie, { text: 'Legacy', terms: [longTerm] })).statusCode).toBe(200);
    expect(await getContext(core.db, userId)).toEqual({ text: 'Legacy', terms: [longTerm] });
    const next = await createContext(core.db, userId, input('Next'));
    await expect(deleteContext(core.db, userId, legacyId)).rejects.toMatchObject({ code: 'not_resumable' });
    await deleteContext(core.db, userId, next.id);
    await deleteContext(core.db, userId, legacyId);
    expect(await listContexts(core.db, userId)).toEqual([]);
    expect(await getContext(core.db, userId)).toEqual({ text: '', terms: [] });
    const fresh = await createContext(core.db, userId, input('Fresh'));
    expect(fresh.active).toBe(true);
  });

  it('проверяет лимиты данных и оставляет чужие ID неразличимыми с неизвестными', async () => {
    const a = await login(alice), b = await login(bob);
    const owned = await createContext(core.db, a.userId, input('A'));
    const api = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, cookie?: string, body?: object, withCsrf = true) => req(method, path, cookie, body, withCsrf);
    expect((await api('GET', '/settings/contexts')).statusCode).toBe(401);
    expect((await api('POST', '/settings/contexts', a.cookie, input('Missing CSRF'), false)).statusCode).toBe(403);
    expect((await api('POST', '/settings/contexts', a.cookie, { ...input('ok'), ownerId: a.userId })).statusCode).toBe(400);
    for (const bad of [input('   '), input('x'.repeat(201)), input('ok', 'x'.repeat(20_001)), input('ok', '', ['']), input('ok', '', ['x'.repeat(201)]), input('ok', '', Array(101).fill('x'))]) {
      expect((await api('POST', '/settings/contexts', a.cookie, bad)).statusCode).toBe(400);
    }
    expect((await api('PUT', `/settings/contexts/${newId()}`, b.cookie, input('steal'))).statusCode).toBe(404);
    expect((await api('PUT', `/settings/contexts/${owned.id}`, b.cookie, input('steal'))).statusCode).toBe(404);
    expect((await api('DELETE', `/settings/contexts/${owned.id}`, a.cookie, undefined, false)).statusCode).toBe(403);
    await disallowEmail(core.db, alice);
    expect((await api('GET', '/settings/contexts', a.cookie)).statusCode).toBe(401);
  });
});
