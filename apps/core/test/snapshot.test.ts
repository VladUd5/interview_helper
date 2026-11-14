import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db.js';
import { parseCatalog, setEnabled, syncCatalog } from '../src/catalog.js';
import { setDualAnswer, getLanguage, setLanguage, setModel } from '../src/settings.js';
import { clearContext, getContext, setContextTerms, setContextText } from '../src/contexts.js';
import { buildSnapshot } from '../src/snapshot.js';
import { insertContext, insertUser, testDb } from './helpers/db.js';

const dev = parseCatalog(readFileSync('config/catalog.dev.yaml', 'utf8'));
let db: Db;
let drop: () => Promise<void>;
let userId: string;
let n = 0;
beforeAll(async () => { ({ db, drop } = await testDb()); });
afterAll(async () => { await drop(); });
beforeEach(async () => {
  await db.query('delete from contexts'); await db.query('delete from user_settings'); await db.query('delete from users');
  await syncCatalog(db, dev);
  await db.query('update catalog_models set enabled = true');
  const label = `u${++n}`;
  userId = await insertUser(db, label);
  await insertContext(db, label);
});

describe('snapshot', () => {
  it('снимок: значения по умолчанию', async () => {
    const s = await buildSnapshot(db, userId, 'm1');
    expect(s.models.text.primary.key).toBe('fake-smart');
    expect(s.models.text.fallbacks.map((f) => f.key)).toEqual(['fake-fast', 'fake-backup']);
    expect(s.models.fast.key).toBe('fake-fast'); expect(s.settings.dualAnswer).toBe(false); expect(s.language).toBe('ru');
    expect(s.models.speech.key).toBe('fake-speech');
    expect(s.models.vision.primary.key).toBe('fake-vision');
    expect(s.models.text.primary).toMatchObject({ reasoning: 'medium', firstTokenDeadlineMs: 3000 });
  });
  it('снимок: выбор пользователя; выключенная модель заменяется моделью по умолчанию', async () => {
    await setModel(db, userId, 'text', 'fake-backup');
    expect((await buildSnapshot(db, userId, 'm1')).models.text.primary.key).toBe('fake-backup');
    await setEnabled(db, 'fake-backup', false);
    expect((await buildSnapshot(db, userId, 'm1')).models.text.primary.key).toBe('fake-smart');
  });
  it('снимок: выключенная запасная добирается из значений по умолчанию', async () => {
    await setEnabled(db, 'fake-backup', false);
    const f = (await buildSnapshot(db, userId, 'm1')).models.text.fallbacks.map((x) => x.key);
    expect(f).toHaveLength(2); expect(f).toContain('fake-fast'); expect(f).not.toContain('fake-backup');
  });
  it('снимок: недобор запасных заполняется повтором, выключенная не попадает никогда', async () => {
    await setEnabled(db, 'fake-backup', false);
    await setEnabled(db, 'fake-vision-3', false);
    const s = await buildSnapshot(db, userId, 'm1');
    expect(s.models.text.fallbacks.map((x) => x.key)).toEqual(['fake-fast', 'fake-fast']);
    expect(s.models.vision.fallbacks.map((x) => x.key)).toEqual(['fake-vision-2', 'fake-vision']);
  });
  it('снимок: язык, двойной ответ и контекст', async () => {
    await setLanguage(db, userId, 'en'); await setDualAnswer(db, userId, true); await setContextText(db, userId, 'Go');
    const s = await buildSnapshot(db, userId, 'm1');
    expect([s.language, s.settings.dualAnswer, s.context.text, s.meetingId, s.userId]).toEqual(['en', true, 'Go', 'm1', userId]);
  });
});

describe('settings and context', () => {
  it('модель чужого вида выбрать нельзя', async () => {
    await expect(setModel(db, userId, 'text', 'fake-speech')).rejects.toMatchObject({ code: 'invalid' });
    await expect(setModel(db, userId, 'text', 'nope')).rejects.toMatchObject({ code: 'invalid' });
    await setEnabled(db, 'fake-backup', false);
    await expect(setModel(db, userId, 'text', 'fake-backup')).rejects.toMatchObject({ code: 'invalid' });
  });
  it('язык только ru или en', async () => {
    await expect(setLanguage(db, userId, 'de')).rejects.toMatchObject({ code: 'invalid' });
    await setLanguage(db, userId, 'en');
    expect(await getLanguage(db, userId)).toBe('en');
  });
  it('контекст: текст, термины, очистка, предел длины', async () => {
    await setContextText(db, userId, 'Go, 5 лет'); await setContextTerms(db, userId, ['goroutine', 'Kafka']);
    expect(await getContext(db, userId)).toEqual({ text: 'Go, 5 лет', terms: ['goroutine', 'Kafka'] });
    await clearContext(db, userId);
    expect(await getContext(db, userId)).toEqual({ text: '', terms: [] });
    await expect(setContextText(db, userId, 'x'.repeat(20001))).rejects.toMatchObject({ code: 'invalid' });
    await expect(setContextTerms(db, userId, Array.from({ length: 101 }, (_, i) => `t${i}`))).rejects.toMatchObject({ code: 'invalid' });
  });
  it('контекст создаётся, если активного нет', async () => {
    await db.query('delete from contexts');
    await setContextText(db, userId, 'привет');
    expect((await getContext(db, userId)).text).toBe('привет');
  });
});
