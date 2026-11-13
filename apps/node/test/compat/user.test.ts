import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bundleAvailable } from '@ia/bundle-tools/loader';
import { call, startNode } from '../harness.js';

const have = bundleAvailable();

describe.skipIf(!have)('user methods', () => {
  let node: Awaited<ReturnType<typeof startNode>>;
  let authed: any;
  beforeAll(async () => {
    node = await startNode();
    authed = (await node.login('user@mail.ru')).client;
  });
  afterAll(async () => { await node.stop(); });

  it('GetUserInfo целиком из токена', async () => {
    const info = await call(authed, 'getUserInfo', {});
    expect(info.user).toMatchObject({ email: 'user@mail.ru', firstName: '', lastName: '', isAdmin: false });
    expect(info.limit).toEqual({ usageLimitSeconds: 0, usageSeconds: 0, audioBlocked: false });
    expect(info.aiCheckboxesEnabled).toBe(false);
    expect(info.welcomeMessage).toBe('');
    expect(info.clientPortraitEnabled).toBe(false);
  });
  it('язык, контекст и быстрые действия', async () => {
    expect((await call(authed, 'getLanguages', {})).languages.map((l: any) => l.id)).toEqual(['ru', 'en']);
    expect((await call(authed, 'getUserLanguage', {})).language.code).toBe('ru');
    await call(authed, 'setUserLanguage', { languageId: 'en' });
    expect((await call(authed, 'getUserLanguage', {})).language.code).toBe('en');
    const bad = await call(authed, 'setUserLanguage', { languageId: 'xx' }).catch((e) => e);
    expect(bad.code).toBe(3);
    expect(bad.details).toBe('Неизвестный язык');
    await call(authed, 'setUserContext', { text: 'Go, 5 лет' });
    expect((await call(authed, 'getUserContext', {})).text).toBe('Go, 5 лет');
    await call(authed, 'deleteUserContext', {});
    expect((await call(authed, 'getUserContext', {})).text).toBe('');
    const qa = (await call(authed, 'getQuickActions', {})).actions;
    expect(qa.map((a: any) => a.label)).toEqual(['Короче', 'Подробнее', 'Пример кода', 'Объясни проще']);
    expect(qa.every((a: any) => a.id && a.promptText)).toBe(true);
    expect((await call(authed, 'getUserSubscription', {})).subscriptionInfo.subscription.plan.name).toBe('Группа');
    expect((await call(authed, 'getUserSubscription', {})).subscriptionInfo).toMatchObject({ isActive: true, isUnlimited: true });
  });
});
