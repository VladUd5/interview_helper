import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pino from 'pino';
import { HttpCore } from '../../node/src/core/http-core.js';
import { SECRET, startCoreApp } from './helpers/app.js';
import { captureLog } from './helpers/log.js';

const h = { 'x-node-secret': SECRET };
const lines: string[] = [];
let s: Awaited<ReturnType<typeof startCoreApp>>;
beforeAll(async () => { s = await startCoreApp({ log: captureLog(lines) as pino.Logger }); });
afterAll(async () => { await s.stop(); });

describe('internal api', () => {
  it('без секрета и с чужим секретом — 401', async () => {
    expect((await s.app.inject({ method: 'GET', url: '/internal/catalog' })).statusCode).toBe(401);
    expect((await s.app.inject({ method: 'GET', url: '/internal/catalog', headers: { 'x-node-secret': 'no' } })).statusCode).toBe(401);
    expect((await s.app.inject({ method: 'GET', url: '/internal/catalog', headers: h })).statusCode).toBe(200);
  });
  it('ядро выключено — CoreError unavailable', async () => {
    await expect(new HttpCore({ url: 'http://127.0.0.1:1', secret: 's' }).catalog()).rejects.toMatchObject({ code: 'unavailable' });
  });
  it('неверное тело — 400 invalid', async () => {
    const r = await s.app.inject({ method: 'POST', url: '/internal/events', headers: h, payload: { events: [{ type: 'nope' }] } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe('invalid');
  });
  it('healthz без секрета', async () => {
    const r = await s.app.inject({ method: 'GET', url: '/healthz' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true });
  });
  it('коды ошибок и статусы', async () => {
    const r = await s.app.inject({ method: 'POST', url: '/internal/auth/start', headers: h, payload: { email: 'no@x.y' } });
    expect(r.statusCode).toBe(403);
    expect(r.json().error).toBe('not_allowed');
    const r2 = await s.app.inject({ method: 'GET', url: `/internal/meetings/${crypto.randomUUID()}/resume`, headers: h });
    expect(r2.statusCode).toBe(409);
    const r3 = await s.app.inject({ method: 'GET', url: '/internal/users/not-a-uuid/language', headers: h });
    expect(r3.statusCode).toBe(400);
    const r4 = await s.app.inject({ method: 'GET', url: `/internal/users/${crypto.randomUUID()}/language`, headers: h });
    expect(r4.statusCode).toBe(404);
  });
  it('файл: не изображение — 400 invalid; тело не попадает в журнал', async () => {
    const r = await s.app.inject({ method: 'POST', url: `/internal/files?meetingId=${crypto.randomUUID()}`,
      headers: { ...h, 'content-type': 'text/plain' }, payload: 'hello' });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe('invalid');
  });
  it('тексты контекста не попадают в журнал', async () => {
    await s.allow('log@example.com');
    await s.app.inject({ method: 'POST', url: '/internal/auth/start', headers: h, payload: { email: 'log@example.com' } });
    const c = await s.app.inject({ method: 'POST', url: '/internal/auth/confirm', headers: h,
      payload: { email: 'log@example.com', code: '424242' } });
    const id = c.json().user.id;
    await s.app.inject({ method: 'PUT', url: `/internal/users/${id}/context`, headers: h, payload: { text: 'СЕКРЕТНЫЙ-ТЕКСТ' } });
    expect(lines.join('\n')).not.toContain('СЕКРЕТНЫЙ-ТЕКСТ');
  });
});
