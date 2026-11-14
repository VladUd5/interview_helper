import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/db.js';
import { parseCatalog, setEnabled, syncCatalog, listCatalog, type CatalogFile } from '../src/catalog.js';
import { testDb } from './helpers/db.js';

const dev = parseCatalog(readFileSync('config/catalog.dev.yaml', 'utf8'));
const without = (f: CatalogFile, key: string): CatalogFile => ({ ...f, models: f.models.filter((m) => m.key !== key) });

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
    const r = await syncCatalog(db, without(dev, 'fake-backup'));
    expect(r.disabled).toBe(1);
    expect((await listCatalog(db)).find((m) => m.key === 'fake-backup')!.enabled).toBe(false);
    expect((await listCatalog(db, { enabledOnly: true })).map((m) => m.key)).not.toContain('fake-backup');
    await syncCatalog(db, dev);
    expect((await listCatalog(db)).find((m) => m.key === 'fake-backup')!.enabled).toBe(true);
  });
  it('setEnabled: неизвестный ключ — not_found', async () => {
    await expect(setEnabled(db, 'nope', false)).rejects.toMatchObject({ code: 'not_found' });
  });
  it('модель по умолчанию выключить нельзя', async () => {
    await expect(setEnabled(db, 'fake-smart', false)).rejects.toMatchObject({ code: 'invalid' });
    expect((await listCatalog(db)).find((m) => m.key === 'fake-smart')!.enabled).toBe(true);
  });
});
