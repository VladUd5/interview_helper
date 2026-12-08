import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/db.js';
import { parseCatalog, setEnabled, syncCatalog, listCatalog, type CatalogFile } from '../src/catalog.js';
import { setModel } from '../src/settings.js';
import { insertUser, testDb } from './helpers/db.js';

const dev = parseCatalog(readFileSync('config/catalog.dev.yaml', 'utf8'));
const target = parseCatalog(readFileSync('config/catalog.nexara.yaml', 'utf8'));

describe('parseCatalog', () => {
  it('подставной каталог проходит проверку', () => {
    expect(dev.models).toHaveLength(7);
    expect(dev.models.every((m) => m.firstTokenDeadlineMs === 3000)).toBe(true);
  });
  it('нарушения перечисляются все сразу', () => {
    const bad = `defaults: {speech: s, text: a, vision: v, fast: nope}
models:
  - {key: s, kind: speech, provider: fake, model: m, title: S}
  - {key: a, kind: text, provider: fake, model: m, title: A, fallbacks: [a]}
  - {key: v, kind: vision, provider: fake, model: m, title: V, fallbacks: [a, s]}`;
    expect(() => parseCatalog(bad)).toThrow(/a: .*две запасные[\s\S]*v: .*того же вида[\s\S]*fast/);
  });
  it('повторяющиеся ключи и запасные-дубли отвергаются', () => {
    const bad = `defaults: {speech: s, text: a, vision: v, fast: a}
models:
  - {key: s, kind: speech, provider: fake, model: m, title: S}
  - {key: s, kind: speech, provider: fake, model: m, title: S}
  - {key: a, kind: text, provider: fake, model: m, title: A, fallbacks: [b, b]}
  - {key: b, kind: text, provider: fake, model: m, title: B, fallbacks: [a, a]}`;
    expect(() => parseCatalog(bad)).toThrow(/s: ключ повторяется[\s\S]*a: .*разными[\s\S]*b: .*разными/);
  });
  it('неизвестный вид и неизвестная глубина рассуждений отвергаются', () => {
    const t = (extra: string) => `defaults: {speech: s, text: s, vision: s, fast: s}\nmodels:\n  - {key: s, provider: fake, model: m, title: S, ${extra}}`;
    expect(() => parseCatalog(t('kind: audio'))).toThrow(/kind/);
    expect(() => parseCatalog(t('kind: speech, reasoning: extreme'))).toThrow(/reasoning/);
  });
});

describe('catalog in database', () => {
  let db: Db;
  let drop: () => Promise<void>;
  beforeAll(async () => { ({ db, drop } = await testDb()); });
  afterAll(async () => { await drop(); });

  it('синхронизация пишет модели и значения по умолчанию; исчезнувшие выключаются', async () => {
    expect(await syncCatalog(db, dev)).toEqual({ upserted: 7, disabled: 0 });
    expect((await db.query('select model_key from app_defaults where name = $1', ['fast'])).rows[0].model_key).toBe('fake-fast');
    const replacement = 'fake-replacement';
    const r = await syncCatalog(db, { ...dev, models: dev.models.map((model) => ({
      ...model, key: model.key === 'fake-backup' ? replacement : model.key,
      fallbacks: model.fallbacks?.map((key) => key === 'fake-backup' ? replacement : key),
    })) });
    expect(r.disabled).toBe(1);
    expect((await listCatalog(db)).find((m) => m.key === 'fake-backup')!.enabled).toBe(false);
    expect((await listCatalog(db, { enabledOnly: true })).map((m) => m.key)).not.toContain('fake-backup');
    await syncCatalog(db, dev);
    expect((await listCatalog(db)).find((m) => m.key === 'fake-backup')!.enabled).toBe(true);
  });
  it('sync отказывается от некорректного файла до изменения каталога и дефолтов', async () => {
    await syncCatalog(db, dev);
    const invalid = { ...dev, defaults: { ...dev.defaults, speech: 'missing' } } as CatalogFile;
    await expect(syncCatalog(db, invalid)).rejects.toThrow(/defaults\.speech/);
    expect((await db.query('select model_key from app_defaults where name = $1', ['speech'])).rows[0].model_key)
      .toBe('fake-speech');
    expect((await listCatalog(db, { enabledOnly: true })).map((m) => m.key)).toContain('fake-speech');
  });
  it('sync публикует capabilities и сбрасывает сохранённый legacy STT на выбор по умолчанию', async () => {
    await syncCatalog(db, dev);
    const userId = await insertUser(db, 'legacy-speech-choice');
    await db.query('insert into user_settings (user_id, speech_model) values ($1, $2)', [userId, 'fake-speech']);
    await syncCatalog(db, target);
    expect((await db.query('select speech_model from user_settings where user_id = $1', [userId])).rows[0].speech_model)
      .toBeNull();
    expect((await listCatalog(db)).find((model) => model.key === 'nexara-realtime')?.features)
      .toEqual(['realtime', 'two-lanes', 'fixed-delay-80ms']);
    await syncCatalog(db, dev);
  });
  it('setEnabled: неизвестный ключ — not_found', async () => {
    await expect(setEnabled(db, 'nope', false)).rejects.toMatchObject({ code: 'not_found' });
  });
  it('модель по умолчанию выключить нельзя', async () => {
    await expect(setEnabled(db, 'fake-smart', false)).rejects.toMatchObject({ code: 'invalid' });
    expect((await listCatalog(db)).find((m) => m.key === 'fake-smart')!.enabled).toBe(true);
  });
  it('sync сохраняет Polza как disabled-кандидатов, а Core запрещает их выбрать', async () => {
    await syncCatalog(db, target);
    const listed = await listCatalog(db);
    expect(listed.find((model) => model.key === 'polza-claude-sonnet-55'))
      .toMatchObject({ enabled: false, features: ['streaming'] });
    expect(listed.find((model) => model.key === 'polza-vision-claude-sonnet-55'))
      .toMatchObject({ enabled: false, features: ['streaming', 'vision'] });
    const userId = await insertUser(db, 'unverified-provider-route');
    await expect(setModel(db, userId, 'text', 'polza-claude-sonnet-55'))
      .rejects.toMatchObject({ code: 'invalid' });
  });
});
