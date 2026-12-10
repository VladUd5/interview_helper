import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bundleAvailable } from '@ia/bundle-tools/loader';
import { CoreError } from '@ia/shared';
import { EngineError } from '../../src/engine/engine.js';
import pino from 'pino';
import { Writable } from 'node:stream';
import { setErrorLogger, toGrpcError } from '../../src/compat/errors.js';
import { createVerifier } from '../../src/compat/auth.js';
import { MemoryCore } from '../../src/core/memory-core.js';
import { call, startNode } from '../harness.js';

const have = bundleAvailable();
if (!have) console.warn('GHOSTGPT_MAIN_JS bundle not found: auth tests are skipped');

describe('CoreError invalid mapping', () => {
  it('код 3 и текст из ошибки', () => {
    const e = toGrpcError(new CoreError('invalid', 'Контекст слишком длинный'));
    expect([e.code, e.details]).toEqual([3, 'Контекст слишком длинный']);
    const g = toGrpcError(new CoreError('invalid'));
    expect([g.code, g.details]).toEqual([3, 'Неверное значение']);
  });
});

describe('EngineError mapping', () => {
  it('коды и тексты', () => {
    const limit = toGrpcError(new EngineError('limit'));
    expect(limit.code).toBe(8);
    expect(limit.details).toContain('limit');
    expect(toGrpcError(new EngineError('limit', 'Мало места')).details).toBe('Мало места');
    const bad = toGrpcError(new EngineError('bad_request'));
    expect([bad.code, bad.details]).toEqual([3, 'Неверный запрос']);
    expect(toGrpcError(new EngineError('bad_request', 'Пустой текст')).details).toBe('Пустой текст');
    const na = toGrpcError(new EngineError('session_not_active', 'custom'));
    expect([na.code, na.details]).toEqual([9, 'Session is not active']);
    expect(toGrpcError(new EngineError('access_denied')).code).toBe(7);
    const rs = toGrpcError(new EngineError('restarting'));
    expect([rs.code, rs.details]).toEqual([14, 'Сервер перезапускается']);
  });
  it('непредвиденная ошибка идёт в журнал только с именем (без стека и сообщения) и становится кодом 13', () => {
    const lines: Record<string, any>[] = [];
    setErrorLogger(pino({ level: 'info' }, new Writable({ write(c, _e, cb) { lines.push(JSON.parse(String(c))); cb(); } })));
    try {
      expect(toGrpcError(new TypeError('boom')).code).toBe(13);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ level: 40, errName: 'TypeError' });
      expect(lines[0]!.stack).toBeUndefined();
      expect(JSON.stringify(lines[0])).not.toContain('boom');
      toGrpcError(new EngineError('limit'));
      expect(lines).toHaveLength(1);
    } finally {
      setErrorLogger(pino({ level: 'silent' }));
    }
  });
});

describe('error texts', () => {
  it('ни один текст ошибки не содержит двоеточия и «Пользователь не найден»', () => {
    for (const code of ['not_allowed', 'code_already_sent', 'invalid_code', 'access_denied', 'unavailable'] as const) {
      const d = toGrpcError(new CoreError(code)).details;
      expect(d).not.toContain(':');
      expect(d).not.toContain('Пользователь не найден');
    }
  });
  it('соответствие кодов', () => {
    expect(toGrpcError(new CoreError('not_allowed')).code).toBe(7);
    expect(toGrpcError(new CoreError('access_denied')).code).toBe(7);
    expect(toGrpcError(new CoreError('code_already_sent')).code).toBe(6);
    expect(toGrpcError(new CoreError('invalid_code')).code).toBe(3);
    expect(toGrpcError(new CoreError('unavailable')).code).toBe(14);
    const other = toGrpcError(new Error('boom'));
    expect(other.code).toBe(13);
    expect(other.details).toBe('Внутренняя ошибка');
  });
});

describe.skipIf(!have)('login', () => {
  let node: Awaited<ReturnType<typeof startNode>>;
  beforeAll(async () => { node = await startNode(); });
  afterAll(async () => { await node.stop(); });
  const core = () => node.deps.core;

  it('вход по коду выдаёт токен, с которым работает GetUserInfo', async () => {
    const anon = node.connect().client;
    core().allow('user@mail.ru');
    expect(await call(anon, 'startEmailLogin', { email: 'user@mail.ru', timezone: '' })).toEqual({ success: true });
    const r = await call(anon, 'confirmEmailLogin', { email: 'user@mail.ru', code: core().lastCode('user@mail.ru'), timezone: '', referralCode: '' });
    expect(r.token).not.toBe('');
    expect(r.user.email).toBe('user@mail.ru');
    expect(r.showReferralSourceSurvey).toBe(false);
    const info = await call(node.connect(r.token).client, 'getUserInfo', {});
    expect(info.user.email).toBe('user@mail.ru');
    expect(info.showReferralSourceSurvey).toBe(false);
    expect(info.showTracker).toBe(true);
  });
  it('почта с пробелами и заглавными — тот же пользователь', async () => {
    const anon = node.connect().client;
    core().allow('case@mail.ru');
    await call(anon, 'startEmailLogin', { email: ' Case@Mail.RU ', timezone: '' });
    const r = await call(anon, 'confirmEmailLogin', { email: 'case@mail.ru', code: core().lastCode(' CASE@mail.ru '), timezone: '', referralCode: '' });
    expect(r.user.email).toBe('case@mail.ru');
  });
  it('регистрация ведёт себя как вход', async () => {
    const anon = node.connect().client;
    core().allow('new@mail.ru');
    expect(await call(anon, 'startEmailRegistration', { email: 'new@mail.ru', firstName: '', lastName: '' })).toEqual({ success: true });
    const r = await call(anon, 'confirmEmailRegistration', { email: 'new@mail.ru', code: core().lastCode('new@mail.ru'), timezone: '', referralCode: '' });
    expect(r.token).not.toBe('');
  });
  it('почта не из списка — код 7; повтор — код 6 «Код уже отправлен»; неверный код — код 3', async () => {
    const anon = node.connect().client;
    expect((await call(anon, 'startEmailLogin', { email: 'x@y.z', timezone: '' }).catch((e) => e)).code).toBe(7);
    core().allow('a@b.c');
    await call(anon, 'startEmailLogin', { email: 'a@b.c', timezone: '' });
    const again = await call(anon, 'startEmailLogin', { email: 'a@b.c', timezone: '' }).catch((e) => e);
    expect(again.code).toBe(6);
    expect(again.details).toBe('Код уже отправлен');
    expect((await call(anon, 'confirmEmailLogin', { email: 'a@b.c', code: '000000x', timezone: '', referralCode: '' }).catch((e) => e)).code).toBe(3);
  });
  it('без токена и с истёкшим токеном — код 16, с мусорным токеном тоже', async () => {
    const anon = node.connect().client;
    const e0 = await call(anon, 'getUserInfo', {}).catch((e) => e);
    expect(e0.code).toBe(16);
    expect(e0.details).toBe('unauthenticated');
    const expired = await core().issueToken('user@mail.ru', { ttlSec: 60, nowSec: Math.floor(Date.now() / 1000) - 3600 });
    expect((await call(node.connect(expired).client, 'getTrackerStages', {}).catch((e) => e)).code).toBe(16);
    expect((await call(node.connect('a.b.c').client, 'getTrackerStages', {}).catch((e) => e)).code).toBe(16);
  });
  it('заглушки с токеном работают', async () => {
    const { client } = await node.login('stub@mail.ru');
    expect(await call(client, 'getTrackerStages', {})).toEqual({ stages: [] });
  });
  it('GetUserInfo отвечает при недоступном ядре; новый ключ — 14, а не 16', async () => {
    const { client } = await node.login('user@mail.ru');
    node.deps.core.failing = true;
    try {
      expect((await call(client, 'getUserInfo', {})).user.email).toBe('user@mail.ru');
      const fresh = await node.deps.core.issueToken('user@mail.ru', { ttlSec: 60 });
      // a verifier without cached keys cannot reach the core
      node.deps.verifier.reset();
      expect((await call(node.connect(fresh).client, 'getUserInfo', {}).catch((e) => e)).code).toBe(14);
    } finally {
      node.deps.core.failing = false;
    }
  });
});

describe.skipIf(!have)('keys and outages over grpc', () => {
  it('GetUserInfo отвечает через 11 минут простоя ядра; мусорные токены дают 16, а не 14', async () => {
    const clock = { t: Date.now() };
    const core = new MemoryCore();
    const node = await startNode({ core, verifier: createVerifier(core, () => clock.t) });
    try {
      const { client } = await node.login('user@mail.ru');
      clock.t += 11 * 60_000;
      core.failing = true;
      expect((await call(client, 'getUserInfo', {})).user.email).toBe('user@mail.ru');
      const spy = vi.spyOn(core, 'jwks');
      const junk = Buffer.from(JSON.stringify({ alg: 'EdDSA', kid: 'nope' })).toString('base64url') + '.e30.sig';
      for (let i = 0; i < 20; i++) {
        expect((await call(node.connect(junk).client, 'getUserInfo', {}).catch((e) => e)).code).toBe(16);
      }
      expect(spy.mock.calls.length).toBeLessThanOrEqual(1);
    } finally {
      await node.stop();
    }
  });
});
