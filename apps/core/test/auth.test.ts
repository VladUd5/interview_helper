import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { generateKeyPair, verifyToken } from '@ia/shared';
import type { Db } from '../src/db.js';
import { allowEmail, confirmCode, disallowEmail, isAllowed, listAllowed, normalizeEmail, requestCode } from '../src/auth/codes.js';
import { createSigner } from '../src/auth/tokens.js';
import { loadCoreConfig } from '../src/config.js';
import { createMailer } from '../src/auth/mailer.js';
import { testDb } from './helpers/db.js';
import { captureLog } from './helpers/log.js';

const t0 = new Date('2026-11-13T10:00:00Z');
const plus = (s: number) => new Date(t0.getTime() + s * 1000);

let db: Db;
let drop: () => Promise<void>;
beforeAll(async () => { ({ db, drop } = await testDb()); });
afterAll(async () => { await drop(); });
beforeEach(async () => {
  await db.query('delete from login_codes');
  await db.query('delete from allowed_emails');
});

describe('auth codes', () => {
  it('код из 6 цифр; подтверждение создаёт пользователя один раз', async () => {
    await allowEmail(db, 'user@mail.ru');
    const { code } = await requestCode(db, 'user@mail.ru', t0);
    expect(code).toMatch(/^\d{6}$/);
    const u1 = await confirmCode(db, 'user@mail.ru', code, plus(5));
    const { code: c2 } = await requestCode(db, 'user@mail.ru', plus(120));
    expect((await confirmCode(db, 'user@mail.ru', c2, plus(125))).id).toBe(u1.id);
    const ctx = await db.query('select active from contexts where user_id = $1', [u1.id]);
    expect(ctx.rows).toEqual([{ active: true }]);
  });
  it('почта с заглавными буквами и пробелами — тот же пользователь', async () => {
    await allowEmail(db, ' User@Mail.RU ');
    const { code } = await requestCode(db, 'USER@mail.ru', t0);
    expect((await confirmCode(db, ' user@MAIL.ru', code, plus(1))).email).toBe('user@mail.ru');
  });
  it('почта не из списка — not_allowed', async () => {
    await expect(requestCode(db, 'x@y.z', t0)).rejects.toMatchObject({ code: 'not_allowed' });
  });
  it('повтор раньше минуты — code_already_sent, позже — новый код', async () => {
    await allowEmail(db, 'a@b.c'); await requestCode(db, 'a@b.c', t0);
    await expect(requestCode(db, 'a@b.c', plus(59))).rejects.toMatchObject({ code: 'code_already_sent' });
    await expect(requestCode(db, 'a@b.c', plus(61))).resolves.toBeDefined();
  });
  it('код живёт 10 минут и одноразовый', async () => {
    await allowEmail(db, 'a@b.c'); const { code } = await requestCode(db, 'a@b.c', t0);
    await expect(confirmCode(db, 'a@b.c', code, plus(601))).rejects.toMatchObject({ code: 'invalid_code' });
    const { code: c2 } = await requestCode(db, 'a@b.c', plus(700));
    await confirmCode(db, 'a@b.c', c2, plus(701));
    await expect(confirmCode(db, 'a@b.c', c2, plus(702))).rejects.toMatchObject({ code: 'invalid_code' });
  });
  it('после 5 неверных попыток верный код не принимается', async () => {
    await allowEmail(db, 'a@b.c'); const { code } = await requestCode(db, 'a@b.c', t0);
    for (let i = 0; i < 5; i++) await expect(confirmCode(db, 'a@b.c', 'x', plus(1))).rejects.toMatchObject({ code: 'invalid_code' });
    await expect(confirmCode(db, 'a@b.c', code, plus(2))).rejects.toMatchObject({ code: 'invalid_code' });
  });
  it('повторная отправка не возвращает потраченные попытки, пока прежний код жив', async () => {
    await allowEmail(db, 'a@b.c'); await requestCode(db, 'a@b.c', t0);
    for (let i = 0; i < 5; i++) await expect(confirmCode(db, 'a@b.c', 'x', plus(1))).rejects.toMatchObject({ code: 'invalid_code' });
    const { code: c2 } = await requestCode(db, 'a@b.c', plus(61));
    await expect(confirmCode(db, 'a@b.c', c2, plus(62))).rejects.toMatchObject({ code: 'invalid_code' });
    const { code: c3 } = await requestCode(db, 'a@b.c', plus(700));
    await expect(confirmCode(db, 'a@b.c', c3, plus(701))).resolves.toMatchObject({ email: 'a@b.c' });
  });
  it('code issue заменяет код и возвращает 5 попыток', async () => {
    await allowEmail(db, 'a@b.c'); await requestCode(db, 'a@b.c', t0);
    for (let i = 0; i < 5; i++) await expect(confirmCode(db, 'a@b.c', 'x', plus(1))).rejects.toMatchObject({ code: 'invalid_code' });
    const { code } = await requestCode(db, 'a@b.c', plus(2), undefined, true);
    await expect(confirmCode(db, 'a@b.c', code, plus(3))).resolves.toMatchObject({ email: 'a@b.c' });
  });
  it('исключённая почта не получает код', async () => {
    await allowEmail(db, 'a@b.c'); await disallowEmail(db, 'a@b.c');
    await expect(requestCode(db, 'a@b.c', t0)).rejects.toMatchObject({ code: 'not_allowed' });
  });
  it('исключённая почта не может подтвердить уже выданный код', async () => {
    await allowEmail(db, 'a@b.c'); const { code } = await requestCode(db, 'a@b.c', t0);
    await disallowEmail(db, 'a@b.c');
    await expect(confirmCode(db, 'a@b.c', code, plus(1))).rejects.toMatchObject({ code: 'not_allowed' });
  });
  it('список разрешённых: добавление, повтор, проверка, исключение', async () => {
    await allowEmail(db, 'B@x.y'); await allowEmail(db, 'b@x.y'); await allowEmail(db, 'a@x.y');
    expect(await listAllowed(db)).toEqual(['a@x.y', 'b@x.y']);
    expect(await isAllowed(db, ' A@X.Y ')).toBe(true);
    await disallowEmail(db, 'a@x.y');
    expect(await isAllowed(db, 'a@x.y')).toBe(false);
    expect(normalizeEmail(' A@B.c ')).toBe('a@b.c');
  });
  it('fixedCode задаёт код; в базе лежит только хэш', async () => {
    await allowEmail(db, 'a@b.c');
    expect((await requestCode(db, 'a@b.c', t0, '000000')).code).toBe('000000');
    const { rows } = await db.query('select code_hash from login_codes');
    expect(rows[0].code_hash).not.toContain('000000');
    expect(rows[0].code_hash).toMatch(/^[0-9a-f]{64}$/);
  });
  it('параллельное подтверждение одного кода удаётся ровно один раз', async () => {
    await allowEmail(db, 'a@b.c'); const { code } = await requestCode(db, 'a@b.c', t0);
    const res = await Promise.allSettled([1, 2, 3, 4].map(() => confirmCode(db, 'a@b.c', code, plus(1))));
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await db.query('select count(*)::int n from users where email = $1', ['a@b.c'])).rows[0].n).toBe(1);
  });
  it('параллельные неверные попытки не дают больше 5', async () => {
    await allowEmail(db, 'a@b.c'); const { code } = await requestCode(db, 'a@b.c', t0);
    await Promise.allSettled(Array.from({ length: 8 }, () => confirmCode(db, 'a@b.c', 'x', plus(1))));
    await expect(confirmCode(db, 'a@b.c', code, plus(2))).rejects.toMatchObject({ code: 'invalid_code' });
  });
  it('параллельные запросы кода — принимается один', async () => {
    await allowEmail(db, 'a@b.c');
    const res = await Promise.allSettled([1, 2, 3].map(() => requestCode(db, 'a@b.c', t0)));
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });
});

describe('tokens and mailer', () => {
  it('токен подписчика проверяется его же ключами и не действует с момента истечения TTL', async () => {
    const s = await createSigner((await generateKeyPair()).privatePem);
    const issuedAt = 1000;
    const expiresAt = issuedAt + loadCoreConfig({}).tokenTtlMs / 1_000;
    const t = await s.sign({ id: 'u1', email: 'a@b.c', role: 'user', createdAt: '' }, issuedAt);
    expect(await verifyToken(s.jwks(), t, expiresAt - 1)).toMatchObject({ userId: 'u1' });
    await expect(verifyToken(s.jwks(), t, expiresAt)).rejects.toThrow();
  });
  it('jwks не содержит закрытой части', async () => {
    const s = await createSigner((await generateKeyPair()).privatePem);
    expect(s.jwks().keys[0]).not.toHaveProperty('d');
  });
  it('без SMTP в production письмо не уходит и код в журнал не пишется', async () => {
    const lines: string[] = [];
    const m = createMailer({ production: true, log: captureLog(lines) });
    await expect(m.sendCode('a@b.c', '123456')).rejects.toThrow();
    expect(lines.join('\n')).not.toContain('123456');
  });
  it('без SMTP вне production код пишется в журнал', async () => {
    const lines: string[] = [];
    await createMailer({ production: false, log: captureLog(lines) }).sendCode('a@b.c', '123456');
    expect(lines.join('\n')).toContain('123456');
  });
});
