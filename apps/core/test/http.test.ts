import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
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
    const c = new HttpCore({ url: 'http://127.0.0.1:1', secret: 's' });
    await expect(c.catalog()).rejects.toMatchObject({ code: 'unavailable' });
    await c.close();
  });
  it('неверное тело — 400 invalid', async () => {
    const r = await s.app.inject({ method: 'POST', url: '/internal/events', headers: h, payload: { events: [{ type: 'nope' }] } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe('invalid');
  });
  it('healthz без секрета и не попадает в info-лог', async () => {
    const before = lines.length;
    const r = await s.app.inject({ method: 'GET', url: '/healthz' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true });
    expect(lines.slice(before)).toEqual([]);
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
      headers: { ...h, 'content-type': 'text/plain' }, payload: 'ТЕЛО-ФАЙЛА' });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe('invalid');
    expect(lines.join('\n')).not.toContain('ТЕЛО-ФАЙЛА');
  });
  it('замеры доходят до latency_samples; плохие значения — 400 invalid', async () => {
    const before = Number((await s.db.query('select count(*) from latency_samples')).rows[0].count);
    const ok = await s.app.inject({ method: 'POST', url: '/internal/latency', headers: h,
      payload: { samples: [{ model: 'fake-fast', firstTokenMs: 250, at: Date.now() }] } });
    expect(ok.statusCode).toBe(200);
    expect(Number((await s.db.query('select count(*) from latency_samples')).rows[0].count)).toBe(before + 1);
    for (const bad of [{ firstTokenMs: 1e12, at: 1 }, { firstTokenMs: -1, at: 1 }, { firstTokenMs: 1, at: 1e300 }]) {
      const r = await s.app.inject({ method: 'POST', url: '/internal/latency', headers: h,
        payload: { samples: [{ model: 'fake-fast', ...bad }] } });
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toBe('invalid');
    }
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

describe('HttpCore: всё неожиданное — unavailable', () => {
  let stub: Server;
  let url = '';
  let reply: (res: import('node:http').ServerResponse) => void = () => undefined;
  beforeAll(async () => {
    stub = createServer((_req, res) => reply(res));
    await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  });
  afterAll(async () => { await Promise.all(made.map((c) => c.close())); stub.closeAllConnections(); await new Promise((r) => stub.close(r)); });

  const send = (status: number, body: string) => (res: import('node:http').ServerResponse) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body);
  };
  const made: HttpCore[] = [];
  const core = (timeoutMs?: number) => {
    const c = new HttpCore({ url, secret: 's', ...(timeoutMs ? { timeoutMs } : {}) });
    made.push(c);
    return c;
  };

  it('5xx', async () => {
    reply = send(500, '{"error":"internal","message":"x"}');
    await expect(core().catalog()).rejects.toMatchObject({ code: 'unavailable' });
  });
  it('401', async () => {
    reply = send(401, '{"error":"unauthorized","message":"x"}');
    await expect(core().catalog()).rejects.toMatchObject({ code: 'unavailable' });
  });
  it('код ошибки с чужим статусом', async () => {
    reply = send(500, '{"error":"not_allowed","message":"x"}');
    await expect(core().startLogin('a@b.c')).rejects.toMatchObject({ code: 'unavailable' });
  });
  it('описанный код с описанным статусом сохраняется', async () => {
    reply = send(403, '{"error":"not_allowed","message":"x"}');
    await expect(core().startLogin('a@b.c')).rejects.toMatchObject({ code: 'not_allowed', message: 'x' });
  });
  it('любой HTTP 403 становится access_denied, а не unavailable', async () => {
    reply = send(403, '{"error":"forbidden","message":"Нет доступа"}');
    await expect(core().getActiveSession('00000000-0000-4000-8000-000000000001')).rejects.toMatchObject({
      code: 'access_denied', message: 'Нет доступа',
    });
    reply = (res) => { res.writeHead(403, { 'content-type': 'text/plain' }); res.end('forbidden'); };
    await expect(core().getActiveSession('00000000-0000-4000-8000-000000000001')).rejects.toMatchObject({
      code: 'access_denied',
    });
  });
  it('2xx не JSON', async () => {
    reply = (res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>'); };
    await expect(core().catalog()).rejects.toMatchObject({ code: 'unavailable' });
  });
  it('срок вызова', async () => {
    reply = () => undefined;
    await expect(core(100).catalog()).rejects.toMatchObject({ code: 'unavailable' });
  });
});
