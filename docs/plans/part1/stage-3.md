# Этап 3. Движок на подставных провайдерах (T14–T24)

Итог этапа: полный путь «звук → реплика → вопрос → ответ» работает на подставных провайдерах, проверочный
клиент на коде настоящего клиента проходит его целиком через узел, ядро и базу.

На этом этапе ответ начинает готовиться в момент подтверждения реплики (`earlyStart: false`), запасная модель
включается только при ошибке (`raceOnDeadline: false`), реплики с вердиктом «сомнительно» автоответ
не запускают. Ранний старт, гонка и проверка моделью — этап 5.

Проверки движка идут с управляемым временем (`vi.useFakeTimers()`); код движка пользуется обычными
`Date.now()` и `setTimeout`.

---

### T14. Интерфейсы провайдеров и подставные реализации

**Файлы**
- Создать: `apps/node/src/providers/{speech,speech-fake,text,text-fake,registry}.ts`, `apps/node/src/engine/deps.ts`
- Проверки: `apps/node/test/providers/fakes.test.ts`

**Интерфейсы — отдаёт**
```ts
// providers/speech.ts
export type SpeechSignal =
  | { kind: 'draft'; text: string }                                    // текст ещё меняется
  | { kind: 'piece'; text: string; confidence: number; startSec: number; endSec: number }   // окончательный кусок
  | { kind: 'pause' }                                                  // говорящий замолчал (~200 мс)
  | { kind: 'utterance_end' }                                          // тишина ~1 с
  | { kind: 'closed'; error?: Error };                                 // соединение закрыто
export interface SpeechStream { write(pcm: Buffer): void; close(): void }
export interface SpeechOpen { lane: Lane; model: string; language: string; terms: string[]; onSignal(s: SpeechSignal): void }
export interface SpeechProvider { open(o: SpeechOpen): SpeechStream }
```
`startSec` и `endSec` — позиция в звуке, отправленном по этому соединению. Звук — PCM 16 кГц, моно, 16 бит:
32 000 байт на секунду.

```ts
// providers/text.ts
export type ChatPart = { type: 'text'; text: string } | { type: 'image'; mime: 'image/jpeg' | 'image/png'; data: Buffer };
export interface ChatMessage { role: 'user' | 'assistant'; parts: ChatPart[] }
export interface TextRequest { model: string; reasoning: Reasoning; system: string; messages: ChatMessage[]; maxTokens?: number; signal: AbortSignal }
export type TextEvent = { type: 'delta'; text: string } | { type: 'usage'; in: number; out: number };
export interface TextProvider { stream(req: TextRequest): AsyncIterable<TextEvent>; warm?(): Promise<void> }
export type TextProviders = (provider: string) => TextProvider;       // бросает для неизвестного имени

// providers/speech-fake.ts
export interface FakeUtterance { lane: Lane; atSec: number; text: string }
export class FakeSpeech implements SpeechProvider {
  constructor(script?: FakeUtterance[]);
  streams(lane: Lane): FakeSpeechStream[];              // все открытые за время жизни, по порядку
}
export interface FakeSpeechStream extends SpeechStream { emit(s: SpeechSignal): void; readonly bytes: number; readonly closed: boolean }

// providers/text-fake.ts
export interface FakeBehavior { firstTokenMs?: number; tokenMs?: number; text?: string; failBeforeFirst?: boolean;
  failAfterChars?: number; empty?: boolean; hang?: boolean }
export class FakeText implements TextProvider {
  behaviors: Record<string, FakeBehavior>;              // по имени модели; '*' — для остальных
  readonly calls: { model: string; req: TextRequest; aborted: boolean; startedAt: number }[];
}
// providers/registry.ts
export function createProviders(env: NodeJS.ProcessEnv): { speech: SpeechProvider; text: TextProviders };

// engine/deps.ts
export interface EventSink { push(e: MeetingEventInput): void }
export interface EngineDeps { core: CoreApi; speech: SpeechProvider; text: TextProviders; sink: EventSink;
  prompts: Prompts; config: EngineConfig; log: Logger }
```
- `FakeSpeech` со сценарием: когда в поток дорожки записано звука на `atSec` секунд — черновик и кусок с текстом
  (`confidence: 0.95`, `startSec: atSec`, `endSec: atSec + 0.3 × число слов`); через 0,2 с звука после `endSec` —
  `pause`; через 1,0 с — `utterance_end`. Время считается по записанному звуку, а не по часам.
- `FakeText` по умолчанию: первый фрагмент через 300 мс, далее слово каждые 20 мс, текст `Ответ <модель>`,
  в конце `usage`. `failBeforeFirst` — ошибка вместо первого фрагмента; `failAfterChars` — ошибка после стольких
  знаков; `empty` — поток закрывается без фрагментов; `hang` — тишина до отмены. Отмена сигналом прекращает поток.
- `createProviders`: `SPEECH_PROVIDER=fake` — `FakeSpeech` со сценарием из файла `FAKE_SPEECH_SCRIPT` (JSON-массив
  `FakeUtterance`); имя текстового провайдера `fake` — `FakeText`. Настоящие добавляются в T25 и T26.
- `Prompts` определяется в T17; до неё `EngineDeps.prompts` можно объявить через `import type`.

**Проверки**
```ts
it('сценарий речи идёт по записанному звуку', () => {
  const got: SpeechSignal[] = [];
  const s = new FakeSpeech([{ lane: 'them', atSec: 1, text: 'как дела?' }]).open({ lane: 'them', model: 'm', language: 'ru', terms: [], onSignal: (x) => got.push(x) });
  s.write(Buffer.alloc(32000 * 0.9)); expect(got).toEqual([]);
  s.write(Buffer.alloc(32000 * 0.2));
  expect(got.at(-1)).toMatchObject({ kind: 'piece', text: 'как дела?', startSec: 1, endSec: 1.6 });
  s.write(Buffer.alloc(32000 * 0.8)); expect(got.at(-1)).toEqual({ kind: 'pause' });
  s.write(Buffer.alloc(32000 * 0.8)); expect(got.at(-1)).toEqual({ kind: 'utterance_end' });
});
it('подставная модель: первый фрагмент через 300 мс, отмена прекращает поток', async () => {
  vi.useFakeTimers(); const t = new FakeText(); const ac = new AbortController(); const out: string[] = [];
  const done = (async () => { for await (const e of t.stream(req('m', ac.signal))) if (e.type === 'delta') out.push(e.text); })().catch(() => {});
  await vi.advanceTimersByTimeAsync(299); expect(out).toEqual([]);
  await vi.advanceTimersByTimeAsync(1); expect(out).toHaveLength(1);
  ac.abort(); await vi.advanceTimersByTimeAsync(1000); await done;
  expect(out).toHaveLength(1); expect(t.calls[0].aborted).toBe(true);
});
it('режимы сбоя', async () => {
  const t = new FakeText(); t.behaviors = { a: { failBeforeFirst: true }, b: { empty: true }, c: { text: 'раз два три', failAfterChars: 4 } };
  await expect(collectText(t, 'a')).rejects.toThrow();
  expect(await collectText(t, 'b')).toBe('');
  await expect(collectText(t, 'c')).rejects.toMatchObject({ partial: 'раз ' });
});
```

**Шаги**
- [ ] Написать проверки
- [ ] Убедиться, что падают: модулей нет
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`
- [ ] Коммит: `feat(node): provider interfaces and fake providers`

---

### T15. Дорожка: сборка реплик, время звука, переподключение

**Файлы**
- Создать: `apps/node/src/engine/lane.ts`
- Проверки: `apps/node/test/engine/lane.test.ts`

**Интерфейсы — берёт:** `SpeechProvider`, `SpeechSignal`, `EngineConfig`.

**Интерфейсы — отдаёт**
```ts
export interface LaneEvents {
  draft(text: string): void;                                      // в открытой реплике появились новые слова
  pause(a: { text: string; speechEndAt: number }): void;          // сигнал «пауза»; text — открытая реплика целиком
  utterance(u: { text: string; confidence: number; startSec: number; endSec: number; speechEndAt: number }): void;
  reconnect(attempt: number): void;
}
export class AudioLane {
  constructor(a: { lane: Lane; provider: SpeechProvider; model: SpeechModel; language: string; terms: string[];
                   config: EngineConfig; events: LaneEvents });
  write(pcm: Buffer): void;     // бросает EngineError('bad_request') для фрагмента больше maxChunkBytes
  commit(): void;               // закрыть открытую реплику сейчас
  openText(): string;           // куски открытой реплики и последний черновик через пробел
  close(): void;
}
```

**Правила**
- Реплика — куски через пробел; `confidence` — среднее по кускам; `startSec` — первого куска, `endSec` — последнего.
- Реплика закрывается (событие `utterance`) по `utterance_end`, по `commit()` или сторожем: через `watchdogMs`
  после `pause`, если `utterance_end` не пришёл. Если кусков нет, а черновик есть, сторож закрывает реплику
  с текстом черновика (`confidence: 0`). После закрытия повторный `utterance_end` без новых кусков игнорируется.
- `speechEndAt` — время прихода на узел звука с позицией `endSec`. Дорожка ведёт таблицу «байт отправлено
  по соединению → `Date.now()`», запись не чаще раза в 100 мс звука; таблица начинается заново с каждым новым
  соединением.
- Пустой фрагмент игнорируется. Нечётный байт придерживается и склеивается со следующим фрагментом.
- Соединение закрылось не по `close()`: открыть заново с паузами 0,5; 1; 2; 4; 8 с (дальше по 8).
  Звук, пришедший за время разрыва, хранится в памяти в пределах `audioBufferMs` (старое отбрасывается),
  после открытия досылается первым; в таблице времени у него настоящее время прихода. Куски открытой
  реплики при разрыве сохраняются.

**Проверки**
```ts
it('реплика собирается из кусков и закрывается по utterance_end', () => {
  feed(1); emit({ kind: 'piece', text: 'Расскажите', confidence: 0.9, startSec: 0.2, endSec: 0.7 });
  emit({ kind: 'piece', text: 'про индексы', confidence: 0.7, startSec: 0.7, endSec: 1.0 });
  emit({ kind: 'utterance_end' });
  expect(utterances).toEqual([expect.objectContaining({ text: 'Расскажите про индексы', confidence: 0.8, startSec: 0.2, endSec: 1.0 })]);
  emit({ kind: 'utterance_end' }); expect(utterances).toHaveLength(1);
});
it('пауза сообщает открытую реплику, черновик сообщает новые слова', () => {
  feed(1); emit({ kind: 'draft', text: 'как' }); expect(drafts.at(-1)).toBe('как');
  emit({ kind: 'piece', text: 'как устроен', confidence: 1, startSec: 0.1, endSec: 0.6 }); emit({ kind: 'pause' });
  expect(pauses.at(-1)!.text).toBe('как устроен');
  emit({ kind: 'draft', text: 'мьютекс' }); expect(lane.openText()).toBe('как устроен мьютекс');
});
it('сторож закрывает реплику через 2 с после паузы', () => {
  feed(1); emit({ kind: 'piece', text: 'вопрос', confidence: 1, startSec: 0, endSec: 0.5 }); emit({ kind: 'pause' });
  vi.advanceTimersByTime(1999); expect(utterances).toHaveLength(0);
  vi.advanceTimersByTime(1); expect(utterances).toHaveLength(1);
});
it('сторож берёт черновик, если кусков нет', () => {
  feed(1); emit({ kind: 'draft', text: 'только черновик' }); emit({ kind: 'pause' });
  vi.advanceTimersByTime(2000);
  expect(utterances[0]).toMatchObject({ text: 'только черновик', confidence: 0 });
});
it('commit закрывает реплику сразу', () => {
  feed(1); emit({ kind: 'piece', text: 'а', confidence: 1, startSec: 0, endSec: 0.3 });
  lane.commit(); expect(utterances).toHaveLength(1);
  lane.commit(); expect(utterances).toHaveLength(1);
});
it('speechEndAt — время прихода звука с концом слова', () => {
  vi.setSystemTime(10_000); lane.write(Buffer.alloc(32000));      // звук 0–1 с пришёл в 10 000
  vi.setSystemTime(11_000); lane.write(Buffer.alloc(32000));      // звук 1–2 с пришёл в 11 000
  emit({ kind: 'piece', text: 'x', confidence: 1, startSec: 1.2, endSec: 1.5 }); emit({ kind: 'utterance_end' });
  expect(utterances[0].speechEndAt).toBe(11_000);
});
it('нечётный, пустой и слишком большой фрагменты', () => {
  lane.write(Buffer.alloc(0)); lane.write(Buffer.alloc(3)); lane.write(Buffer.alloc(5));
  expect(speech.streams('them')[0].bytes).toBe(8);
  expect(() => lane.write(Buffer.alloc(1_048_577))).toThrow(expect.objectContaining({ code: 'bad_request' }));
  lane.write(Buffer.alloc(2)); expect(speech.streams('them')[0].bytes).toBe(10);
});
it('разрыв: переподключение через 0,5 с, буфер 5 с досылается, куски реплики целы', () => {
  feed(1); emit({ kind: 'piece', text: 'начало', confidence: 1, startSec: 0, endSec: 0.5 });
  emit({ kind: 'closed', error: new Error('net') });
  lane.write(Buffer.alloc(32000 * 7));                            // 7 с за время разрыва
  vi.advanceTimersByTime(500);
  const s2 = speech.streams('them')[1];
  expect(s2.bytes).toBe(32000 * 5); expect(reconnects).toEqual([1]);
  s2.emit({ kind: 'piece', text: 'конец', confidence: 1, startSec: 0.1, endSec: 0.4 }); s2.emit({ kind: 'utterance_end' });
  expect(utterances[0].text).toBe('начало конец');
});
it('close закрывает соединение и не переподключается', () => {
  lane.close(); vi.advanceTimersByTime(10_000);
  expect(speech.streams('them')).toHaveLength(1); expect(speech.streams('them')[0].closed).toBe(true);
});
```
`feed(sec)` пишет столько секунд тишины; `emit` — сигнал в последний поток дорожки.

**Шаги**
- [ ] Написать проверки
- [ ] Убедиться, что падают: модуля нет
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`
- [ ] Коммит: `feat(node): audio lane with utterance assembly and reconnect`

---

### T16. Правила поиска вопроса

**Файлы**
- Создать: `apps/node/src/engine/detector.ts`, `apps/node/test/fixtures/questions.jsonl`
- Проверки: `apps/node/test/engine/detector.test.ts`

**Интерфейсы — отдаёт**
```ts
export function normalizeText(s: string): string;      // NFC, trim, пробелы в один, нижний регистр
export function judge(text: string, recent?: string[]): { verdict: Verdict; confidence: number };
```

**Правила** (по порядку; срабатывает первое)
1. Нормализованный текст совпадает с одной из `recent` (последние три реплики собеседника) — `not_question`, 0.1.
2. Оканчивается на `?` — `question`, 0.95.
3. Начинается с вопросительного слова или оборота либо содержит его после обращения — `question`, 0.85.
   Русские: что, как, почему, зачем, когда, где, какой (и формы), чем отличается, в чём разница, расскажите,
   расскажи, объясните, объясни, опишите, приведите пример, можете ли, знаете ли. Английские: what, how, why,
   when, where, which, explain, describe, tell me, can you, could you, what's the difference, walk me through.
4. Постановка задачи — `question`, 0.8: напишите, реализуйте, решите, спроектируйте; write, implement, design, solve.
5. Меньше трёх слов либо целиком из поддакиваний (угу, ага, хорошо, понятно, окей, ладно, так, да, нет;
   ok, okay, right, got it, sure, yes, no) — `not_question`, 0.1.
6. Четыре слова и больше — `unsure`, 0.5. Остальное — `not_question`, 0.1.

**Размеченный набор** `questions.jsonl`: строки `{"text": "...", "label": "question" | "not_question"}`.
Не меньше 150 строк, из них не меньше 50 на английском и не меньше 50 с меткой `not_question`. Реплики —
как их отдаёт распознавание: с пунктуацией и без неё, с обрывами и словами-паразитами.

**Проверки**
```ts
it.each([
  ['Расскажите, как работает сборщик мусора в Go?', 'question'],
  ['чем отличается процесс от потока', 'question'],
  ['Напишите функцию разворота списка', 'question'],
  ['What is the difference between TCP and UDP', 'question'],
  ['Can you walk me through your last project', 'question'],
  ['угу', 'not_question'], ['Хорошо, понятно', 'not_question'], ['ok got it', 'not_question'],
  ['Мы сейчас используем Kafka для очередей', 'unsure'],
])('%s → %s', (text, verdict) => expect(judge(text).verdict).toBe(verdict));
it('повтор недавней реплики — не вопрос', () => {
  expect(judge('Как устроен мьютекс?', ['как устроен  МЬЮТЕКС?']).verdict).toBe('not_question');
});
it('набор: точность вердикта «вопрос» не ниже 0,95, полнота с учётом «сомнительно» не ниже 0,9', () => {
  const rows = readJsonl('apps/node/test/fixtures/questions.jsonl');
  expect(rows.length).toBeGreaterThanOrEqual(150);
  const said = rows.filter((r) => judge(r.text).verdict === 'question');
  expect(said.filter((r) => r.label === 'question').length / said.length).toBeGreaterThanOrEqual(0.95);
  const real = rows.filter((r) => r.label === 'question');
  expect(real.filter((r) => judge(r.text).verdict !== 'not_question').length / real.length).toBeGreaterThanOrEqual(0.9);
});
```

**Шаги**
- [ ] Написать проверки и размеченный набор
- [ ] Убедиться, что падают: модуля нет
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`
- [ ] Коммит: `feat(node): rule-based question detector with labeled set`

---

### T17. Сборка запроса к модели

**Файлы**
- Создать: `apps/node/src/engine/prompt.ts`, `apps/node/prompts/{base,auto,manual,screenshot,short,classifier}.md`
- Проверки: `apps/node/test/engine/prompt.test.ts`

**Интерфейсы — отдаёт**
```ts
export interface Prompts { base: string; auto: string; manual: string; screenshot: string; short: string; classifier: string }
export function loadPrompts(dir: string): Prompts;                  // бросает, если файла нет или он пуст
export interface TranscriptItem { lane: Lane; text: string }
export interface QaPair { question: string; answer: string }
export type PromptKind = 'auto' | 'manual' | 'screenshot' | 'short';
export function buildRequest(a: { kind: PromptKind; snapshot: Snapshot; transcript: TranscriptItem[]; qa: QaPair[];
  question: string; images: ImageIn[]; prompts: Prompts; config: EngineConfig }): { system: string; messages: ChatMessage[] };
```

**Формат**
- `system` одинаков для всех видов запроса внутри встречи (чтобы провайдер мог его кэшировать):
  ```
  <base.md>

  Язык ответа: <русский | английский>

  ## Контекст кандидата
  <текст контекста или «—»>
  ```
- Одно сообщение пользователя; пустые разделы пропускаются:
  ```
  ## Разговор
  Собеседник: …
  Я: …

  ## Предыдущие вопросы
  В: …
  О: …

  ## Задание
  <инструкция вида: auto.md | manual.md | screenshot.md | short.md>

  ## Вопрос
  <вопрос>
  ```
  затем картинки отдельными частями.
- «Разговор» — последние реплики целиком, пока сумма длин не превысит `transcriptChars`; порядок — как шли.
- «Предыдущие вопросы» — последние `qaPairs` пар; ответ обрезается до `qaAnswerChars` знаков с `…` в конце.
- Содержание файлов: `base.md` — ассистент на собеседовании, ответ от первого лица, сначала суть, код блоками,
  без рассуждений о самом себе; `auto.md` — ответить на вопрос собеседника; `manual.md` — выполнить запрос
  пользователя с учётом разговора; `screenshot.md` — решить задачу с экрана; `short.md` — ответ в 2–3 фразах;
  `classifier.md` — ответить одним словом `yes` или `no`, является ли реплика вопросом или заданием кандидату.

**Проверки**
```ts
it('system не зависит от вида запроса', () => {
  expect(build({ kind: 'auto' }).system).toBe(build({ kind: 'screenshot' }).system);
  expect(build({ kind: 'auto' }).system).toContain('## Контекст кандидата\nGo, 5 лет');
  expect(build({ kind: 'auto' }).system).toContain('Язык ответа: русский');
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
it('два последних вопроса, ответ обрезан до 600 знаков', () => {
  const qa = [{ question: 'q1', answer: 'a' }, { question: 'q2', answer: 'b'.repeat(700) }, { question: 'q3', answer: 'c' }];
  const t = text(build({ qa }));
  expect(t).not.toContain('q1'); expect(t).toContain('В: q2\nО: ' + 'b'.repeat(600) + '…'); expect(t).toContain('В: q3\nО: c');
});
it('картинки идут частями после текста', () => {
  const m = build({ kind: 'screenshot', images: [{ mime: 'image/jpeg', data: Buffer.from([1]) }], question: '' }).messages[0];
  expect(m.parts.map((p) => p.type)).toEqual(['text', 'image']);
  expect((m.parts[0] as any).text).not.toContain('## Вопрос');
});
it('loadPrompts бросает на пустом файле', () => { expect(() => loadPrompts(dirWithEmptyFile)).toThrow(/short\.md/); });
```
`build` подставляет значения по умолчанию; `text(r)` — текст первой части сообщения.

**Шаги**
- [ ] Написать проверки
- [ ] Убедиться, что падают: модуля нет
- [ ] Реализовать; написать шесть файлов инструкций
- [ ] `npm test`, `npm run typecheck`
- [ ] Коммит: `feat(node): prompt assembly and instruction files`

---

### T18. Запуск модели и запасные

**Файлы**
- Создать: `apps/node/src/engine/generation.ts`
- Проверки: `apps/node/test/engine/generation.test.ts`

**Интерфейсы — отдаёт**
```ts
export interface GenerationHooks { onRequest(model: TextModel, index: number): void; onFirst(): void; onDelta(text: string): void }
export interface GenerationResult { outcome: 'done' | 'cut' | 'failed' | 'aborted'; model: string; fallbackIndex: number;
  usage: { in: number; out: number } | null }
export function generate(a: { choice: TextChoice; body: { system: string; messages: ChatMessage[]; maxTokens?: number };
  providers: TextProviders; signal: AbortSignal; hooks: GenerationHooks; raceOnDeadline: boolean }): Promise<GenerationResult>;
```

**Правила** (при `raceOnDeadline: false`; гонка — T29)
- Модели пробуются по порядку: основная (`fallbackIndex: 0`), первая запасная (1), вторая (2).
- Ошибка или закрытие потока **до первого фрагмента** — следующая модель. Пустой ответ (поток закрылся без
  фрагментов) считается таким же сбоем.
- Все три не ответили — `failed`; ни один фрагмент наружу не ушёл.
- Ошибка **после первого фрагмента** — `cut`; на другую модель не переключаться.
- Сигнал отмены — `aborted`; идущий запрос к провайдеру обрывается.
- `model` в результате — ключ каталога (`TextModel.key`) модели, чей текст ушёл наружу; при `failed` — ключ основной.

**Проверки**
```ts
it('основная отвечает', async () => {
  const r = await run();
  expect(r.result).toMatchObject({ outcome: 'done', model: 'fake-smart', fallbackIndex: 0, usage: expect.any(Object) });
  expect(r.text).toBe('Ответ smart-model'); expect(r.requests).toEqual([['fake-smart', 0]]);
});
it('сбой до первых слов — первая запасная', async () => {
  fake.behaviors['smart-model'] = { failBeforeFirst: true };
  expect((await run()).result).toMatchObject({ outcome: 'done', model: 'fake-fast', fallbackIndex: 1 });
});
it('пустой ответ — тоже сбой', async () => {
  fake.behaviors['smart-model'] = { empty: true }; fake.behaviors['fast-model'] = { empty: true };
  expect((await run()).result).toMatchObject({ outcome: 'done', model: 'fake-backup', fallbackIndex: 2 });
});
it('все три не ответили — failed, наружу ничего не ушло', async () => {
  fake.behaviors['*'] = { failBeforeFirst: true };
  const r = await run(); expect(r.result.outcome).toBe('failed'); expect(r.text).toBe(''); expect(fake.calls).toHaveLength(3);
});
it('обрыв после первых слов — cut, без переключения', async () => {
  fake.behaviors['smart-model'] = { text: 'раз два три', failAfterChars: 4 };
  const r = await run(); expect(r.result).toMatchObject({ outcome: 'cut', fallbackIndex: 0 }); expect(r.text).toBe('раз '); expect(fake.calls).toHaveLength(1);
});
it('отмена обрывает запрос', async () => {
  fake.behaviors['smart-model'] = { hang: true };
  const p = run(); await vi.advanceTimersByTimeAsync(100); ac.abort();
  expect((await p).result.outcome).toBe('aborted'); expect(fake.calls[0].aborted).toBe(true);
});
```
В проверках `choice` — `fake-smart` (модель `smart-model`) с запасными `fake-fast` (`fast-model`) и `fake-backup` (`backup-model`).

**Шаги**
- [ ] Написать проверки
- [ ] Убедиться, что падают: модуля нет
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`
- [ ] Коммит: `feat(node): generation runner with sequential fallbacks`

---

### T19. Ход ответа

**Файлы**
- Создать: `apps/node/src/engine/turn.ts`
- Проверки: `apps/node/test/engine/turn.test.ts`

**Интерфейсы — отдаёт**
```ts
export type TurnState = 'preparing' | 'announced' | 'streaming' | 'finished';
export class Turn {
  readonly id: string; readonly kind: RequestKind; readonly question: string; readonly marks: AnswerMarks;
  state: TurnState; outcome: AnswerOutcome | null; text: string;
  constructor(a: { kind: RequestKind; question: string; state: 'preparing' | 'streaming';
                   config: Pick<EngineConfig, 'announceTtlMs' | 'readerGraceMs'>; onAbandoned(): void });
  push(delta: string): void;
  announce(): void;
  attach(): AnswerReader;
  canAttach(now: number): boolean;
  finish(outcome: AnswerOutcome, tail?: string): void;
}
```

**Правила**
- `push` копит текст и отдаёт фрагмент текущему читателю. После `finish` игнорируется.
- `announce`: `preparing → announced`, ставит `marks.confirm`. Если за `announceTtlMs` никто не подключился — `onAbandoned()`.
- `attach`: новый читатель получает **весь накопленный текст одним фрагментом** и дальше — новые фрагменты.
  Прежний читатель закрывается штатно. `announced → streaming`. У завершённого хода читатель получает весь
  текст и сразу закрывается. Первая доставка непустого текста читателю ставит `marks.clientFirst`.
- Читатель ушёл (`reader.close()`), и ход ещё идёт: если за `readerGraceMs` никто не подключился — `onAbandoned()`.
- `canAttach(now)`: `announced` — да; `streaming` и `finished` — да, пока с первого подключения прошло не больше
  `readerGraceMs`; `preparing` — нет.
- `finish(outcome, tail)`: дописывает `tail` в текст и читателю, ставит `marks.end`, закрывает читателя штатно,
  снимает таймеры. Повторный `finish` игнорируется.
- `onAbandoned` только сообщает владельцу; владелец сам обрывает модель и вызывает `finish('cancelled')`.

**Проверки**
```ts
it('читатель получает накопленное и новое; закрывается по finish', async () => {
  const t = turn('preparing'); t.push('А'); t.announce(); const r = read(t.attach());
  t.push('Б'); t.finish('done'); expect(await r).toEqual(['А', 'Б']);
});
it('второй читатель получает текст с начала, первый закрыт штатно', async () => {
  const t = turn('streaming'); const r1 = read(t.attach()); t.push('раз '); const r2 = read(t.attach());
  t.push('два'); t.finish('done');
  expect(await r1).toEqual(['раз ']); expect(await r2).toEqual(['раз ', 'два']);
});
it('подключение к завершённому ходу отдаёт весь текст и закрывается', async () => {
  const t = turn('streaming'); t.attach(); t.push('готово'); t.finish('done');
  expect(await read(t.attach())).toEqual(['готово']);
});
it('объявленный ход без читателя брошен через 5 с', () => {
  const t = turn('preparing'); t.announce();
  vi.advanceTimersByTime(4999); expect(abandoned).toBe(0); vi.advanceTimersByTime(1); expect(abandoned).toBe(1);
});
it('читатель ушёл: ожидание нового 1 с', () => {
  const t = turn('streaming'); const r = t.attach(); t.push('x'); r.close();
  vi.advanceTimersByTime(999); expect(abandoned).toBe(0); vi.advanceTimersByTime(1); expect(abandoned).toBe(1);
});
it('новый читатель в пределах ожидания отменяет бросание', () => {
  const t = turn('streaming'); t.attach().close(); vi.advanceTimersByTime(500); t.attach();
  vi.advanceTimersByTime(5000); expect(abandoned).toBe(0);
});
it('canAttach: окно в 1 с от первого подключения', () => {
  const t = turn('preparing'); expect(t.canAttach(Date.now())).toBe(false);
  t.announce(); expect(t.canAttach(Date.now())).toBe(true);
  t.attach(); t.finish('done');
  expect(t.canAttach(Date.now() + 1000)).toBe(true); expect(t.canAttach(Date.now() + 1001)).toBe(false);
});
it('хвост дописывается в текст; отметки ставятся', async () => {
  const t = turn('streaming'); const r = read(t.attach()); t.push('текст'); t.finish('cut', ' [оборван]');
  expect(await r).toEqual(['текст', ' [оборван]']); expect(t.text).toBe('текст [оборван]'); expect(t.outcome).toBe('cut');
  expect(t.marks.clientFirst).toBeDefined(); expect(t.marks.end).toBeDefined();
});
```

**Шаги**
- [ ] Написать проверки
- [ ] Убедиться, что падают: модуля нет
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`
- [ ] Коммит: `feat(node): answer turn with replay and reader grace`

---

### T20. Встреча: автоответ и запросы пользователя

**Файлы**
- Создать: `apps/node/src/engine/meeting.ts`
- Проверки: `apps/node/test/engine/meeting.test.ts`

**Интерфейсы — берёт:** `AudioLane` (T15), `judge`, `normalizeText` (T16), `buildRequest` (T17), `generate` (T18),
`Turn` (T19), `EngineDeps`, `msg`.

**Интерфейсы — отдаёт**
```ts
export class Meeting {
  readonly id: string; readonly userId: string; readonly startedAt: number;
  constructor(a: { snapshot: Snapshot; autoAnswer: boolean; deps: EngineDeps; history?: MeetingEvent[] });
  attachLane(lane: Lane, onUtterance: (u: UtteranceOut) => void, onEnd: (err?: EngineError) => void): LaneHandle;
  setAutoAnswer(on: boolean): void;
  ask(text: string, images: ImageIn[]): AnswerReader;        // бросает EngineError('limit' | 'bad_request')
  streamCount(): number;                                     // сколько потоков клиента подключено
  close(): void;                                             // закрывает дорожки, ходы, вызывает onEnd у потоков
}
```

**Правила**
- Дорожка создаётся при первом `attachLane` и живёт до `close()`. Новый `attachLane` той же дорожки заменяет
  поток клиента: прежнему вызывается `onEnd()` без ошибки, соединение с распознаванием не трогается.
- Каждая закрытая реплика: событие `utterance` в `sink`, запись в ленту встречи (в памяти — последние 500),
  `UtteranceOut` клиенту. Для `them` вердикт считается всегда (`judge` с тремя последними его репликами);
  для `me` — `verdict: null`.
- **Автоответ:** дорожка `them`, автоответ включён, вердикт `question` → создаётся ход `auto` с вопросом — текстом
  реплики, сразу стартует модель, ход объявляется, у `UtteranceOut` `autoTriggered: true`. Событие `request`
  (`auto`) пишется в момент объявления. Прежний скрытый ход отменяется (`cancelled`).
- **`ask` без картинок** (`n = normalizeText(text)`):
  1. Есть скрытый объявленный ход и (`n === ''` или `n === normalizeText(ход.question)`) → подключиться к нему;
     он становится видимым, прежний видимый вытесняется.
  2. Иначе видимый ход вида `auto` с `canAttach(now)` и тем же условием на текст → подключиться к нему.
  3. Иначе `n === ''` → новый ход `ask`. Вопрос: список — закрытые реплики собеседника плюс открытая
     (`lane.openText()`, вердикт по правилам на лету); берётся последняя с вердиктом `question`, а если такой
     нет — последние подряд до трёх, через пробел. Список пуст → читатель отдаёт `msg(language, 'no_question')`
     и закрывается; ход и события не создаются.
  4. Иначе → новый ход `text` с вопросом `text`.
- **`ask` с картинками** на этом этапе — `EngineError('bad_request')`; реализуется в T33.
- Новый видимый ход вытесняет прежний видимый и скрытый: их запросы к модели обрываются, исход `superseded`.
- Вид запроса к модели: `auto` и `ask` → `auto.md`; `text` → `manual.md`. Модель — `snapshot.models.text`.
- Исход генерации: `done` → `finish('done')`; `cut` → `finish('cut', msg('cut'))`; `failed` →
  `finish('failed', msg('exhausted'))`. `onAbandoned` → оборвать модель, `finish('cancelled')`.
- При завершении хода пишется событие `answer` (модель, номер запасной, текст, исход, отметки, расход).
  Ходы с исходом `done` и `cut` попадают в список «предыдущие вопросы».
- Отметки: `speechEnd` — из реплики; `pause` — время сигнала «пауза» этой реплики; `decision` — момент
  вердикта; `confirm` — объявление; `request`, `modelFirst` — из `generate`; у ходов `ask` и `text` `speechEnd`
  не ставится, `decision` — момент получения запроса.
- Больше `asksPerMinute` вызовов `ask` за скользящую минуту — `EngineError('limit', 'Слишком много запросов (limit)')`.
- Переподключение дорожки к распознаванию (`LaneEvents.reconnect`) — служебное событие `lane_reconnect`
  с `data: { lane, attempt }` (проект 5.2).
- `history` (события ядра) при создании восстанавливает ленту и «предыдущие вопросы»; используется в T34.

**Проверки**
```ts
it('вопрос собеседника объявляет ход; пустой запрос получает ответ', async () => {
  say('them', 'Как работает сборщик мусора?');
  expect(out.at(-1)).toMatchObject({ lane: 'them', verdict: 'question', autoTriggered: true });
  const r = read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(2000);
  expect(joined(await r)).toBe('Ответ smart-model'); expect(fake.calls).toHaveLength(1);
});
it.each(['text-first', 'empty-first'] as const)('два запроса клиента (%s) — одна генерация, полный текст у второго', async (order) => {
  say('them', 'Как работает сборщик мусора?');
  const first = meeting.ask(order === 'text-first' ? 'Как работает сборщик мусора?' : '', []); const r1 = read(first);
  await vi.advanceTimersByTimeAsync(100); first.close();
  const r2 = read(meeting.ask(order === 'text-first' ? '' : 'Как работает сборщик мусора?', []));
  await vi.advanceTimersByTimeAsync(3000);
  expect(joined(await r2)).toBe('Ответ smart-model'); expect(fake.calls).toHaveLength(1); await r1;
});
it('второй запрос после конца короткого ответа получает тот же текст без новой генерации', async () => {
  fake.behaviors['smart-model'] = { firstTokenMs: 10, tokenMs: 1, text: 'Да.' };
  say('them', 'Это правда?'); const first = meeting.ask('Это правда?', []); const r1 = read(first);
  await vi.advanceTimersByTimeAsync(100); expect(joined(await r1)).toBe('Да.');
  expect(joined(await read(meeting.ask('', [])))).toBe('Да.'); expect(fake.calls).toHaveLength(1);
});
it('текст второго запроса отличается регистром и пробелами — тот же ход', async () => {
  say('them', 'Как работает сборщик мусора?');
  const r = read(meeting.ask('  как работает   СБОРЩИК мусора? ', [])); await vi.advanceTimersByTimeAsync(3000);
  expect(joined(await r)).toBe('Ответ smart-model'); expect(events('request').map((e) => e.kind)).toEqual(['auto']);
});
it('речь пользователя автоответ не запускает', () => {
  say('me', 'Как работает сборщик мусора?');
  expect(out.at(-1)).toMatchObject({ lane: 'me', verdict: null, autoTriggered: false }); expect(fake.calls).toHaveLength(0);
});
it('автоответ выключен: объявления нет, вердикт есть, «Спросить» отвечает на этот вопрос', async () => {
  meeting.setAutoAnswer(false); say('them', 'Что такое индекс?');
  expect(out.at(-1)).toMatchObject({ verdict: 'question', autoTriggered: false });
  read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(3000);
  expect(events('request')[0]).toMatchObject({ kind: 'ask', text: 'Что такое индекс?' });
});
it('«Спросить» позже окна подключения запускает новую генерацию', async () => {
  say('them', 'Что такое индекс?'); read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(5000);
  read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(3000);
  expect(fake.calls).toHaveLength(2); expect(events('request').map((e) => e.kind)).toEqual(['auto', 'ask']);
});
it('собеседник молчал — сообщение, модель не вызывается', async () => {
  expect(joined(await read(meeting.ask('', [])))).toBe('Собеседник пока ничего не спросил.'); expect(fake.calls).toHaveLength(0);
});
it('нет вопросов — берутся три последние реплики; незаконченная входит как есть', async () => {
  for (const t of ['Мы используем Kafka для очередей сообщений', 'Нагрузка около тысячи запросов', 'База у нас PostgreSQL в основном', 'Сервисы написаны на Go целиком']) say('them', t);
  draft('them', 'и ещё есть Redis');
  read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(3000);
  expect(events('request')[0].text).toBe('База у нас PostgreSQL в основном Сервисы написаны на Go целиком и ещё есть Redis');
});
it('текстовый запрос вытесняет идущий автоответ', async () => {
  fake.behaviors['smart-model'] = { hang: true };
  say('them', 'Что такое индекс?'); const r1 = read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(200);
  fake.behaviors['smart-model'] = {}; const r2 = read(meeting.ask('Объясни короче', [])); await vi.advanceTimersByTimeAsync(3000);
  await r1; expect(joined(await r2)).toBe('Ответ smart-model'); expect(fake.calls[0].aborted).toBe(true);
  expect(events('answer').map((e) => e.outcome)).toEqual(['superseded', 'done']);
});
it('объявленный ход никто не забрал — отмена через 5 с', async () => {
  fake.behaviors['smart-model'] = { hang: true }; say('them', 'Что такое индекс?');
  await vi.advanceTimersByTimeAsync(5000);
  expect(fake.calls[0].aborted).toBe(true); expect(events('answer')[0].outcome).toBe('cancelled');
});
it('все модели недоступны — сообщение в тексте, поток закрыт штатно', async () => {
  fake.behaviors['*'] = { failBeforeFirst: true }; say('them', 'Что такое индекс?');
  expect(joined(await read(meeting.ask('', [])))).toBe('Модели сейчас недоступны. Попробуйте ещё раз.');
  expect(events('answer')[0].outcome).toBe('failed');
});
it('обрыв посреди ответа — пометка в конце', async () => {
  fake.behaviors['smart-model'] = { text: 'раз два три', failAfterChars: 4 }; say('them', 'Что такое индекс?');
  const r = read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(3000);
  expect(joined(await r)).toBe('раз \n\n— Ответ оборван. Нажмите «Спросить» ещё раз.');
});
it('события и отметки времени', async () => {
  say('them', 'Что такое индекс?'); read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(3000);
  expect(sink.map((e) => e.type)).toEqual(['utterance', 'request', 'answer']);
  const m = events('answer')[0].marks;
  expect(m.speechEnd! <= m.confirm! && m.request! <= m.modelFirst! && m.modelFirst! <= m.clientFirst! && m.clientFirst! <= m.end!).toBe(true);
});
it('31-й запрос за минуту отклоняется', () => {
  for (let i = 0; i < 30; i++) meeting.ask('x' + i, []);
  expect(() => meeting.ask('ещё', [])).toThrow(expect.objectContaining({ code: 'limit' }));
});
it('разрыв с распознаванием попадает в ленту служебным событием', () => {
  meeting.attachLane('them', () => {}, () => {}); speech.streams('them')[0].emit({ kind: 'closed', error: new Error('net') });
  vi.advanceTimersByTime(500);
  expect(sink.at(-1)).toMatchObject({ type: 'service', kind: 'lane_reconnect', data: { lane: 'them', attempt: 1 } });
});
it('новый поток той же дорожки заменяет прежний без ошибки', () => {
  const ends: unknown[] = []; meeting.attachLane('me', () => {}, (e) => ends.push(e ?? null)); meeting.attachLane('me', () => {}, () => {});
  expect(ends).toEqual([null]); expect(meeting.streamCount()).toBe(1); expect(speech.streams('me')).toHaveLength(1);
});
```
`say(lane, text)` — записать звук и выдать в дорожку `piece`, `pause`, `utterance_end`; `draft(lane, text)` — выдать
черновик; `read(reader)` — собрать фрагменты в массив; `joined` — склеить; `events(type)` — события из `sink`.

**Шаги**
- [ ] Написать проверки
- [ ] Убедиться, что падают: модуля нет
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`
- [ ] Коммит: `feat(node): meeting orchestration for auto-answer and user requests`

---

### T21. Реестр встреч: лимиты, автозакрытие, служебные события

**Файлы**
- Изменить: `apps/node/src/engine/engine.ts` (каркас из T5 наполняется настоящими встречами)
- Проверки: `apps/node/test/engine/engine.test.ts`; `registry.test.ts` из T5 остаётся зелёным

**Интерфейсы:** форма `MeetingEngine` — из T5; `EngineDeps` — из T14.

**Правила**
- `openMeeting`: при `activeMeetings().length >= maxMeetings` — `EngineError('limit', 'Достигнут предел встреч на сервере (limit)')`.
  Иначе `core.openMeeting`, создаётся `Meeting`, служебное событие `meeting_open`.
- `attachLane`, `ask`, `setAutoAnswer` для неизвестной или чужой встречи — `EngineError('session_not_active')`.
- Раз в `aliveMs` по каждой активной встрече — служебное событие `alive`.
- Автозакрытие: `streamCount() === 0` дольше `noStreamCloseMs` либо возраст встречи больше `maxMeetingMs` →
  закрыть с причиной `node`.
- Закрытие встречи: `meeting.close()` (потоки дорожек получают `onEnd(EngineError('session_not_active'))`),
  служебное событие `meeting_close` с причиной, `core.closeMeeting(id, reason)`. Сбой ядра при закрытии
  пишется в журнал и не мешает закрытию.
- `closeActiveMeeting(userId)` — причина `user`.
- `shutdown()` — остановка узла, а не конец встреч: `core.closeMeeting` не вызывается, событие `meeting_close`
  не пишется; потоки дорожек получают `onEnd(EngineError('restarting'))` (клиенту уходит код 14, и он
  переподключается), идущие ходы завершаются `cancelled`, очередь событий досылается (проект 5.11, 10).
- Сбой `core.openMeeting` с `access_denied` → `EngineError('access_denied')`; с `unavailable` — пробрасывается.

**Проверки**
```ts
it('41-я встреча отклоняется', async () => {
  for (let i = 0; i < 40; i++) await engine.openMeeting({ userId: 'u' + i, title: 't', autoAnswer: true });
  await expect(engine.openMeeting({ userId: 'u40', title: 't', autoAnswer: true })).rejects.toMatchObject({ code: 'limit' });
});
it('события открытия, жизни и закрытия', async () => {
  const { meetingId } = await engine.openMeeting({ userId: 'u1', title: 't', autoAnswer: true });
  await engine.attachLane({ meetingId, userId: 'u1', lane: 'me', onUtterance() {}, onEnd() {} });
  await vi.advanceTimersByTimeAsync(60_000); await engine.closeActiveMeeting('u1');
  expect(service().map((e) => e.kind)).toEqual(['meeting_open', 'alive', 'meeting_close']);
  expect(core.closed).toEqual([[meetingId, 'user']]);
});
it('10 минут без потоков — закрытие узлом; поток откладывает закрытие', async () => {
  const a = await engine.openMeeting({ userId: 'u1', title: 't', autoAnswer: true });
  const h = await engine.attachLane({ meetingId: a.meetingId, userId: 'u1', lane: 'me', onUtterance() {}, onEnd() {} });
  await vi.advanceTimersByTimeAsync(20 * 60_000); expect(engine.activeMeetings()).toHaveLength(1);
  h.close(); await vi.advanceTimersByTimeAsync(10 * 60_000 + 1000);
  expect(engine.activeMeetings()).toHaveLength(0); expect(core.closed).toEqual([[a.meetingId, 'node']]);
});
it('встреча дольше 4 часов закрывается, поток получает session_not_active', async () => {
  const a = await engine.openMeeting({ userId: 'u1', title: 't', autoAnswer: true }); const ends: any[] = [];
  await engine.attachLane({ meetingId: a.meetingId, userId: 'u1', lane: 'me', onUtterance() {}, onEnd: (e) => ends.push(e) });
  await vi.advanceTimersByTimeAsync(4 * 3600_000 + 60_000);
  expect(ends[0]).toMatchObject({ code: 'session_not_active' });
});
it('остановка узла не закрывает встречи в ядре, потоки получают restarting', async () => {
  const a = await engine.openMeeting({ userId: 'u1', title: 't', autoAnswer: true }); const ends: any[] = [];
  await engine.attachLane({ meetingId: a.meetingId, userId: 'u1', lane: 'me', onUtterance() {}, onEnd: (e) => ends.push(e) });
  await engine.shutdown();
  expect(ends[0]).toMatchObject({ code: 'restarting' }); expect(core.closed).toEqual([]);
  expect(service().map((e) => e.kind)).not.toContain('meeting_close');
});
it('недоступное ядро не мешает закрыть встречу', async () => {
  await engine.openMeeting({ userId: 'u1', title: 't', autoAnswer: true }); core.failing = true;
  await engine.closeActiveMeeting('u1'); expect(engine.activeMeetings()).toHaveLength(0);
});
it('исключённый из списка получает access_denied', async () => {
  core.deny('u9');
  await expect(engine.openMeeting({ userId: 'u9', title: 't', autoAnswer: true })).rejects.toMatchObject({ code: 'access_denied' });
});
```
`core.closed` и `core.deny` — добавить в `MemoryCore` (T4) как проверочные помощники.

**Шаги**
- [ ] Написать проверки
- [ ] Убедиться, что падают
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`
- [ ] Коммит: `feat(node): engine limits, auto-close and service events`

---

### T22. Очередь событий для ядра

**Файлы**
- Создать: `apps/node/src/engine/outbox.ts`
- Проверки: `apps/node/test/engine/outbox.test.ts`

**Интерфейсы — отдаёт**
```ts
export class Outbox implements EventSink {
  constructor(a: { core: CoreApi; config: Pick<EngineConfig, 'outboxFlushMs' | 'outboxBatch' | 'outboxMax'>; log: Logger });
  push(e: MeetingEventInput): void;       // добавляет id = newId() и at
  size(): number;
  stop(): Promise<void>;                  // досылает очередь, ждёт не дольше 5 с
}
```

**Правила**
- `at` — `Date.now()`, но строго больше `at` предыдущего события этой очереди (при совпадении +1 мс).
- Отправка: когда накопилось `outboxBatch` событий или прошло `outboxFlushMs` с первого неотправленного.
  Пачки не больше `outboxBatch`, одна за другой.
- Сбой отправки: события остаются в очереди, повтор через 1, 2, 4, 8, 16, 30 с (дальше по 30). `push` при этом не ждёт и не бросает.
- Переполнение сверх `outboxMax`: отбрасываются самые старые события типа `service`, когда их нет — самые
  старые остальные. Число отброшенных пишется в журнал.

**Проверки**
```ts
it('пачка уходит через секунду', async () => {
  box.push(ev('a')); await vi.advanceTimersByTimeAsync(999); expect(core.events).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1); expect(core.events).toHaveLength(1);
});
it('50 событий уходят сразу, пачками не больше 50', async () => {
  for (let i = 0; i < 120; i++) box.push(ev('e' + i)); await vi.advanceTimersByTimeAsync(1100);
  expect(core.batches.map((b) => b.length)).toEqual([50, 50, 20]);
});
it('время событий строго растёт', () => {
  vi.setSystemTime(5000); box.push(ev('a')); box.push(ev('b')); box.push(ev('c'));
  expect(queued().map((e) => e.at)).toEqual([5000, 5001, 5002]);
});
it('ядро недоступно — события ждут и уходят после восстановления, без дублей', async () => {
  core.failing = true; box.push(ev('a')); await vi.advanceTimersByTimeAsync(10_000); expect(box.size()).toBe(1);
  core.failing = false; await vi.advanceTimersByTimeAsync(30_000);
  expect(core.events).toHaveLength(1); expect(box.size()).toBe(0);
});
it('переполнение: сначала отбрасываются старые служебные', async () => {
  core.failing = true; const b = new Outbox({ core, config: { outboxFlushMs: 1000, outboxBatch: 50, outboxMax: 3 }, log });
  b.push(service('alive')); b.push(ev('u1')); b.push(ev('u2')); b.push(ev('u3'));
  expect(queuedOf(b).map((e) => e.type)).toEqual(['utterance', 'utterance', 'utterance']);
  b.push(ev('u4')); expect(queuedOf(b).map((e: any) => e.text)).toEqual(['u2', 'u3', 'u4']);
});
it('stop досылает очередь', async () => {
  box.push(ev('a')); const p = box.stop(); await vi.advanceTimersByTimeAsync(10); await p;
  expect(core.events).toHaveLength(1);
});
```
`core.batches` — добавить в `MemoryCore`: массив пачек, как они пришли в `pushEvents`.

**Шаги**
- [ ] Написать проверки
- [ ] Убедиться, что падают: модуля нет
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`
- [ ] Коммит: `feat(node): bounded event outbox with retries`

---

### T23. Совместимый вход поверх настоящего движка

**Файлы**
- Изменить: `apps/node/src/compat/handlers/{audio,answer,session}.ts`, `apps/node/src/main.ts`, `apps/node/test/harness.ts`
- Проверки: `apps/node/test/compat/meeting.test.ts`, `apps/node/test/compat/logs.test.ts`

**Интерфейсы — берёт:** `MeetingEngine` (T21), `Outbox` (T22), `createProviders` (T14), `loadPrompts` (T17).

**Что меняется**
- `main.ts` собирает узел: провайдеры, инструкции, очередь событий, движок; по `SIGTERM` — `engine.shutdown()`,
  `outbox.stop()`, остановка серверов.
- `StreamAudio`: `EngineError('bad_request')` из `handle.audio` завершает **этот поток** кодом 3, встреча живёт.
  `onEnd()` без ошибки — штатное завершение потока; с ошибкой — код по `toGrpcError`.
- `SendManualMessage`: `EngineError('limit')` — код 8.
- Журнал: обработчики и движок не передают в `log.info` и выше поля с текстом реплик, запросов, ответов и контекста.

**Проверки** (настоящий gRPC, клиент из бандла, подставные провайдеры; время настоящее, сценарии короткие)
```ts
it('вопрос собеседника: реплика с autoAiTriggered, два запроса клиента, один ответ', async () => {
  const s = await session({ script: [{ lane: 'them', atSec: 0.5, text: 'Расскажите, как работает сборщик мусора в Go?' }] });
  const got = s.transcripts(); s.silence('interviewer', 2.5);
  const t = await got.next();
  expect(t).toMatchObject({ speaker: 'system', text: 'Расскажите, как работает сборщик мусора в Go?', questionDetected: true, autoAiTriggered: true });
  const first = s.manual(t.text); await sleep(100); first.destroy();
  expect(await collect(s.manual(''))).toEqual({ text: 'Ответ smart-model', error: null });
  expect(fakeText.calls).toHaveLength(1);
});
it('речь пользователя приходит с speaker user и без объявления', async () => {
  const s = await session({ script: [{ lane: 'me', atSec: 0.5, text: 'Что такое индекс?' }] }); const got = s.transcripts();
  s.silence('user', 2.5);
  expect(await got.next()).toMatchObject({ speaker: 'user', autoAiTriggered: false });
});
it('слишком большой фрагмент рвёт только свой поток', async () => {
  const s = await session({}); const a = s.audio('user');
  a.write(chunk(s.id, 'user', Buffer.alloc(1_048_577))); expect((await firstError(a)).code).toBe(3);
  const b = s.audio('user'); b.write(chunk(s.id, 'user', Buffer.alloc(3200))); b.write(chunk(s.id, 'user', Buffer.alloc(0)));
  b.write(chunk(s.id, 'user', Buffer.alloc(3201))); await sleep(200);
  expect(engine.activeMeetings()).toHaveLength(1);
});
it('клиент оборвал ответ и не вернулся — модель остановлена через секунду', async () => {
  fakeText.behaviors['smart-model'] = { hang: true }; const s = await session({});
  const st = s.manual('Вопрос'); await sleep(100); st.destroy(); await sleep(1300);
  expect(fakeText.calls[0].aborted).toBe(true);
});
it('второй поток той же дорожки заменяет первый штатно', async () => {
  const s = await session({}); const a = s.audio('user'); a.write(chunk(s.id, 'user', Buffer.alloc(3200))); await sleep(100);
  const b = s.audio('user'); b.write(chunk(s.id, 'user', Buffer.alloc(3200)));
  expect(await ended(a)).toEqual({ error: null });
});
it('CompleteSession завершает потоки кодом 9 с точным текстом', async () => {
  const s = await session({}); const a = s.audio('user'); a.write(chunk(s.id, 'user', Buffer.alloc(3200))); await sleep(100);
  await call(s.client, 'completeSession', {});
  const e = await firstError(a); expect(e.code).toBe(9); expect(e.details).toBe('Session is not active');
});
// logs.test.ts
it('тексты разговора не попадают в журнал уровня info', async () => {
  const lines = captureLogs('info'); const s = await session({ script: [{ lane: 'them', atSec: 0.5, text: 'Секретный вопрос про зарплату?' }] });
  const got = s.transcripts(); s.silence('interviewer', 2.5); const t = await got.next(); await collect(s.manual(''));
  await call(s.client, 'setUserContext', { text: 'Контекст с тайной' });
  const all = lines.join('\n');
  for (const secret of ['Секретный вопрос', 'Ответ smart-model', 'Контекст с тайной']) expect(all).not.toContain(secret);
});
```
`session(opts)` в `harness.ts`: узел с `MemoryCore`, вход, `CreateSession`; `s.silence(speaker, sec)` шлёт тишину
фрагментами по 100 мс в реальном времени; `s.manual(text)` — поток `SendManualMessage`.

**Шаги**
- [ ] Написать проверки
- [ ] Убедиться, что падают: движок не подключён
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`
- [ ] Коммит: `feat(node): compat entry on top of the meeting engine`

---

### T24. Проверочный клиент и сквозная проверка

**Файлы**
- Создать: `tools/testclient/src/{client,wav,main}.ts`
- Проверки: `tools/testclient/test/e2e.test.ts`, `tools/testclient/test/wav.test.ts`

**Интерфейсы — отдаёт**
```ts
// client.ts — ведёт себя как настоящий клиент, использует его код протокола и gRPC из бандла
export class TestClient {
  constructor(a: { addr: string; secure?: boolean });
  login(email: string, code: string): Promise<void>;
  createSession(title: string, autoAnswer: boolean): Promise<string>;
  openAudio(sessionId: string): AudioPair;
  play(audio: AudioPair, lane: Lane, pcm: Buffer): Promise<void>;        // в реальном времени, фрагменты по 100 мс
  respondToTrigger(sessionId: string, detected: string, order?: 'text-first' | 'empty-first'): Promise<AnswerResult>;
  ask(sessionId: string, text: string): Promise<AnswerResult>;
  complete(): Promise<void>;
  close(): void;
}
export interface AudioPair { onTranscript(cb: (t: any) => void): void; write(lane: Lane, pcm: Buffer): void; end(): void }
export interface AnswerResult { text: string; firstChunkAt: number; endedAt: number; error: string | null }
// wav.ts
export function readWavPcm(path: string): Buffer;     // только 16 кГц, моно, 16 бит; иначе Error с названием несовпавшего параметра
```
- `respondToTrigger` повторяет интерфейс клиента: при `text-first` сразу шлёт запрос с текстом реплики, через
  100 мс рвёт его и шлёт пустой; при `empty-first` — наоборот. Возвращает результат второго потока.
- Дорожка `me` → `speaker: 'user'`, `them` → `speaker: 'interviewer'`; `format: 'pcm'`.
- `main.ts`: `testclient --addr <хост:порт> [--secure] --email <почта> --code <код> --them <wav> [--me <wav>] [--order text-first|empty-first]`.
  На каждое объявление печатает строку: время реплики, задержку первого фрагмента от реплики, длину ответа.
  Код выхода 1, если объявлений не было или ответ пуст.

**Проверки**
```ts
it('WAV другого формата отклоняется с названием параметра', () => {
  expect(() => readWavPcm(wav44k)).toThrow(/sample rate/i);
  expect(readWavPcm(wav16kMono).length).toBe(32000);
});
it('сквозной путь через узел, ядро и базу', async () => {
  const sys = await startSystem({ script: [{ lane: 'them', atSec: 1, text: 'Расскажите, как работает сборщик мусора в Go?' }] });
  const c = new TestClient({ addr: sys.addr }); await c.login('user@mail.ru', '000000');
  const id = await c.createSession('Проверка', true); const audio = c.openAudio(id);
  const triggers: any[] = []; audio.onTranscript((t) => t.autoAiTriggered && triggers.push(t));
  await Promise.all([c.play(audio, 'them', Buffer.alloc(32000 * 3)), c.play(audio, 'me', Buffer.alloc(32000 * 3))]);
  expect(triggers).toHaveLength(1);
  const a = await c.respondToTrigger(id, triggers[0].text);
  expect(a).toMatchObject({ text: 'Ответ smart-model', error: null });
  await c.complete(); await sys.flush();
  const feed = await sys.feed(id);
  expect(feed.filter((e) => e.type !== 'service').map((e) => e.type)).toEqual(['utterance', 'request', 'answer']);
  expect(feed.find((e) => e.type === 'answer')).toMatchObject({ outcome: 'done', model: 'fake-smart' });
  expect(feed.filter((e) => e.type === 'service').map((e: any) => e.kind)).toEqual(expect.arrayContaining(['meeting_open', 'meeting_close']));
  expect((await sys.meetingRow(id)).close_reason).toBe('user');
});
```
`startSystem` поднимает в одном процессе ядро (своя схема базы, `DEV_FIXED_CODE=000000`, подставной каталог,
почта разрешена) и узел (`HttpCore`, подставные провайдеры) на свободных портах; `sys.flush()` досылает
очередь событий; `sys.feed(id)` — `meetingFeed`.

**Шаги**
- [ ] Написать проверки
- [ ] Убедиться, что падают: клиента нет
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`
- [ ] Проверка вручную: настоящий клиент GhostGPT против локальных узла и ядра с подставными провайдерами
      (`FAKE_SPEECH_SCRIPT` с вопросом на 10-й секунде): реплика в окне расшифровки, автоответ в виджете,
      «Спросить», текстовый запрос, быстрое действие. Записать в `docs/reports/handshake.md`, в каком порядке
      пришли два запроса на объявление
- [ ] Коммит: `feat(tools): test client on the real client's protocol code and end-to-end test`
