import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { judge, normalizeText } from '../../src/engine/detector.js';

interface Row { text: string; label: 'question' | 'not_question' }

function readJsonl(file: string): Row[] {
  return readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8')
    .split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as Row);
}

describe('normalizeText', () => {
  it('NFC, обрезка, один пробел, нижний регистр', () => {
    expect(normalizeText('  Как  УСТРОЕН\tмьютекс?  ')).toBe('как устроен мьютекс?');
    expect(normalizeText('й'.normalize('NFD'))).toBe('й'.normalize('NFC'));
  });
});

describe('judge', () => {
  it.each([
    ['Расскажите, как работает сборщик мусора в Go?', 'question'],
    ['чем отличается процесс от потока', 'question'],
    ['Напишите функцию разворота списка', 'question'],
    ['What is the difference between TCP and UDP', 'question'],
    ['Can you walk me through your last project', 'question'],
    ['угу', 'not_question'], ['Хорошо, понятно', 'not_question'], ['ok got it', 'not_question'],
    ['Мы сейчас используем Kafka для очередей', 'unsure'],
  ])('%s → %s', (text, verdict) => expect(judge(text).verdict).toBe(verdict));

  it.each([
    ['Что-то у меня пропал звук', 'unsure'],
    ['Howard works on the infrastructure team now', 'unsure'],
    ['Какао мы не используем в этом проекте', 'unsure'],
    ['Иван, расскажите про опыт с очередями', 'question'],
    ['So, can you tell me about yourself', 'question'],
    ['Хорошо, а как вы тестируете', 'question'],
    ['как я уже говорил мы используем Postgres', 'unsure'],
    ['Мы используем Kafka, как и многие', 'unsure'],
    ['Мы используем Kafka — что дальше', 'unsure'],
    ['Okay okay okay', 'not_question'],
  ])('границы слов и обращение: %s → %s', (text, verdict) => expect(judge(text).verdict).toBe(verdict));

  it.each([
    ['Как мы можем это ускорить', 'question'],
    ['Как мы будем масштабировать сервис', 'question'],
    ['Как я могу оптимизировать этот запрос', 'question'],
    ['Когда мы говорим про индексы, что вы имеете в виду', 'question'],
    ['How would we scale this', 'question'],
    ['When we deploy, how do we roll back', 'question'],
    ['What we need to do is cache it', 'unsure'],
    ['Как мы говорили, это работает быстро', 'unsure'],
    ['Что ж, давайте начнём', 'unsure'],
    ['Так что в итоге мы перешли на облако', 'unsure'],
    ['Which is why we ended up choosing Postgres', 'unsure'],
    ['Как известно, индексы ускоряют чтение', 'unsure'],
    ['Мы используем Kafka, что удобно', 'unsure'],
  ])('узкое исключение повествовательных: %s → %s', (text, verdict) => expect(judge(text).verdict).toBe(verdict));

  it('уверенность по правилам', () => {
    expect(judge('Как устроен мьютекс?').confidence).toBe(0.95);
    expect(judge('как устроен мьютекс').confidence).toBe(0.85);
    expect(judge('напишите функцию').confidence).toBe(0.8);
    expect(judge('Мы используем Kafka для очередей').confidence).toBe(0.5);
    expect(judge('угу').confidence).toBe(0.1);
  });

  it('повтор недавней реплики — не вопрос', () => {
    expect(judge('Как устроен мьютекс?', ['как устроен  МЬЮТЕКС?']).verdict).toBe('not_question');
  });
  it('повтор не зависит от конечной пунктуации', () => {
    expect(judge('Как устроен мьютекс', ['как устроен мьютекс?']).verdict).toBe('not_question');
    expect(judge('Как устроен мьютекс?', ['Как устроен мьютекс']).verdict).toBe('not_question');
  });
  it('другая реплика в recent не мешает', () => {
    expect(judge('Как устроен мьютекс?', ['угу', 'Что такое семафор?']).verdict).toBe('question');
  });

  it('набор: точность вердикта «вопрос» не ниже 0,95, полнота с учётом «сомнительно» не ниже 0,9', () => {
    const rows = readJsonl('../fixtures/questions.jsonl');
    expect(rows.length).toBeGreaterThanOrEqual(150);
    expect(rows.filter((r) => /[a-z]/i.test(r.text) && !/[а-яё]/i.test(r.text)).length).toBeGreaterThanOrEqual(50);
    expect(rows.filter((r) => r.label === 'not_question').length).toBeGreaterThanOrEqual(50);
    const said = rows.filter((r) => judge(r.text).verdict === 'question');
    expect(said.filter((r) => r.label === 'question').length / said.length).toBeGreaterThanOrEqual(0.95);
    const real = rows.filter((r) => r.label === 'question');
    const missed = real.filter((r) => judge(r.text).verdict === 'not_question');
    expect(missed.length / real.length).toBeLessThanOrEqual(0.1);
  });
});
