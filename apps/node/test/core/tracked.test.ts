import { describe, expect, it } from 'vitest';
import { CoreError, type CoreApi } from '@ia/shared';
import { trackCore } from '../../src/core/tracked.js';

const stub = (fail: () => unknown): CoreApi => ({
  getLanguage: async () => { const f = fail(); if (f) throw f; return 'ru'; },
}) as unknown as CoreApi;

describe('trackCore', () => {
  it('до первого вызова ядро ok, успешный вызов оставляет ok', async () => {
    const t = trackCore(stub(() => null));
    expect(t.state()).toBe('ok');
    expect(await t.core.getLanguage('u')).toBe('ru');
    expect(t.state()).toBe('ok');
  });
  it('unavailable и сетевой сбой дают down, следующий успех возвращает ok', async () => {
    let err: unknown = new CoreError('unavailable');
    const t = trackCore(stub(() => err));
    await expect(t.core.getLanguage('u')).rejects.toThrow();
    expect(t.state()).toBe('down');
    err = new TypeError('fetch failed');
    await expect(t.core.getLanguage('u')).rejects.toThrow('fetch failed');
    expect(t.state()).toBe('down');
    err = null;
    await t.core.getLanguage('u');
    expect(t.state()).toBe('ok');
  });
  it('предметная ошибка ядра не считается сбоем', async () => {
    let err: unknown = new CoreError('unavailable');
    const t = trackCore(stub(() => err));
    await expect(t.core.getLanguage('u')).rejects.toThrow();
    err = new CoreError('not_found');
    await expect(t.core.getLanguage('u')).rejects.toMatchObject({ code: 'not_found' });
    expect(t.state()).toBe('ok');
  });
});
