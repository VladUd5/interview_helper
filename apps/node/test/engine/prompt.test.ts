import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Snapshot } from '@ia/shared';
import { loadEngineConfig } from '../../src/config.js';
import { buildRequest, loadPrompts, type Prompts, type PromptKind, type QaPair, type TranscriptItem } from '../../src/engine/prompt.js';
import type { ImageIn } from '../../src/engine/engine.js';
import type { ChatMessage } from '../../src/providers/text.js';

const prompts: Prompts = { base: 'BASE', auto: 'AUTO', manual: 'MANUAL', screenshot: 'SHOT', short: 'SHORT', classifier: 'CLS' };
const config = loadEngineConfig({} as NodeJS.ProcessEnv);

interface Over { kind?: PromptKind; transcript?: TranscriptItem[]; qa?: QaPair[]; question?: string; images?: ImageIn[]; context?: Snapshot['context']; language?: string }
function build(o: Over = {}): { system: string; messages: ChatMessage[] } {
  const snapshot = { meetingId: 'm', userId: 'u', language: o.language ?? 'ru', context: o.context ?? { text: 'Go, 5 лет', terms: [] } } as Snapshot;
  return buildRequest({ kind: o.kind ?? 'auto', snapshot, transcript: o.transcript ?? [], qa: o.qa ?? [], question: o.question ?? 'вопрос', images: o.images ?? [], prompts, config });
}
const text = (r: { messages: ChatMessage[] }): string => (r.messages[0]!.parts[0] as { text: string }).text;

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
function tmp(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), 'prompts-'));
  dirs.push(d);
  for (const [n, c] of Object.entries(files)) writeFileSync(join(d, n), c);
  return d;
}
const all = (over: Record<string, string> = {}): Record<string, string> => ({
  'base.md': 'b\n', 'auto.md': 'a', 'manual.md': 'm', 'screenshot.md': 's', 'short.md': 'sh', 'classifier.md': 'c', ...over,
});

describe('buildRequest', () => {
  it('system не зависит от вида запроса', () => {
    expect(build({ kind: 'auto' }).system).toBe(build({ kind: 'screenshot' }).system);
    expect(build({ kind: 'auto' }).system).toContain('## Контекст кандидата\nGo, 5 лет');
    expect(build({ kind: 'auto' }).system).toContain('Язык ответа: русский');
    expect(build({ language: 'en' }).system).toContain('Язык ответа: английский');
    expect(build().system).toBe('BASE\n\nЯзык ответа: русский\n\n## Контекст кандидата\nGo, 5 лет');
  });
  it('пустой контекст заменяется прочерком', () => {
    expect(build({ context: { text: '', terms: [] } }).system).toMatch(/## Контекст кандидата\n—$/);
  });
  it('разделы идут по порядку, пустые пропущены', () => {
    const t = text(build({ kind: 'auto', transcript: [{ lane: 'them', text: 'Привет' }, { lane: 'me', text: 'Здравствуйте' }], qa: [], question: 'Что такое индекс?' }));
    expect(t).toBe(`## Разговор\nСобеседник: Привет\nЯ: Здравствуйте\n\n## Задание\n${prompts.auto}\n\n## Вопрос\nЧто такое индекс?`);
  });
  it('разговор ограничен 6000 знаков, берутся последние реплики целиком', () => {
    const transcript = Array.from({ length: 10 }, (_, i) => ({ lane: 'them' as const, text: String(i).repeat(1000) }));
    const t = text(build({ transcript }));
    expect(t).toContain('9'.repeat(1000)); expect(t).toContain('4'.repeat(1000)); expect(t).not.toContain('3'.repeat(1000));
  });
  it('последняя реплика включается, даже если одна превышает лимит', () => {
    const t = text(build({ transcript: [{ lane: 'them', text: 'a' }, { lane: 'me', text: 'z'.repeat(7000) }] }));
    expect(t).toContain('z'.repeat(7000)); expect(t).not.toContain('Собеседник: a');
  });
  it('два последних вопроса, ответ обрезан до 600 знаков', () => {
    const qa = [{ question: 'q1', answer: 'a' }, { question: 'q2', answer: 'b'.repeat(700) }, { question: 'q3', answer: 'c' }];
    const t = text(build({ qa }));
    expect(t).not.toContain('q1'); expect(t).toContain('В: q2\nО: ' + 'b'.repeat(600) + '…'); expect(t).toContain('В: q3\nО: c');
    expect(t).toContain('## Предыдущие вопросы\nВ: q2');
  });
  it('картинки идут частями после текста', () => {
    const m = build({ kind: 'screenshot', images: [{ mime: 'image/jpeg', data: Buffer.from([1]) }], question: '' }).messages[0]!;
    expect(m.role).toBe('user');
    expect(m.parts.map((p) => p.type)).toEqual(['text', 'image']);
    expect((m.parts[0] as { text: string }).text).not.toContain('## Вопрос');
    expect((m.parts[0] as { text: string }).text).toContain('SHOT');
  });
});

describe('loadPrompts', () => {
  it('читает шесть файлов и обрезает пробелы', () => {
    expect(loadPrompts(tmp(all()))).toEqual({ base: 'b', auto: 'a', manual: 'm', screenshot: 's', short: 'sh', classifier: 'c' });
  });
  it('бросает на пустом файле', () => { expect(() => loadPrompts(tmp(all({ 'short.md': ' \n' })))).toThrow(/short\.md/); });
  it('бросает на отсутствующем файле', () => {
    const files = all(); delete (files as Record<string, string | undefined>)['manual.md'];
    expect(() => loadPrompts(tmp(files))).toThrow(/manual\.md/);
  });
  it('реальные файлы репозитория загружаются', () => {
    const p = loadPrompts(fileURLToPath(new URL('../../prompts', import.meta.url)));
    expect(p.classifier).toMatch(/yes/); expect(p.classifier).toMatch(/no/);
  });
});
