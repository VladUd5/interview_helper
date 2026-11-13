# Этап 5. Скорость (T28–T32)

Итог этапа: ответ готовится уже на паузе, зависшая модель обгоняется запасной, сомнительные реплики проверяет
быстрая модель, по настройке приходят два ответа, каталог показывает измеренную скорость моделей.

После каждой задачи этапа, если есть ключи, повторяется замер из T27 и строка добавляется в
`docs/reports/speed-baseline.md`: так видно, что дал каждый приём.

---

### T28. Ранний старт ответа

**Файлы**
- Изменить: `apps/node/src/engine/meeting.ts`, `apps/node/src/config.ts` (`earlyStart` по умолчанию `true`)
- Проверки: `apps/node/test/engine/early-start.test.ts`; проверки T20 остаются зелёными при `earlyStart: true`

**Интерфейсы:** без новых; используется `LaneEvents.pause`, `LaneEvents.draft`, `AudioLane.commit`, `Turn` в состоянии `preparing`.

**Правила** (проект 5.4, «Автоответ»)
1. Сигнал `pause` на дорожке `them`, автоответ включён, `judge(текст открытой реплики)` даёт `question` →
   создаётся скрытый ход `auto` в состоянии `preparing`, запрос к модели уходит сразу. Ставятся отметки
   `pause`, `decision`, `request`. Заводится таймер подтверждения на `confirmTimerMs`.
2. Событие `draft` на дорожке `them` (появились новые слова), пока ход в `preparing` → запрос к модели
   обрывается, ход завершается `cancelled`, таймер снимается, в `sink` уходит служебное событие
   `prep_cancelled` с `data: { reason: 'speech' }`. Событие `answer` для такого хода не пишется.
3. Подтверждение — что раньше: реплика закрылась сама (`utterance_end`) или сработал таймер, тогда встреча
   вызывает `lane.commit()`. Если текст закрытой реплики равен вопросу хода — ход объявляется, у `UtteranceOut`
   `autoTriggered: true`. Если текст другой — ход отменяется как в пункте 2, а реплика обрабатывается по
   обычному пути (вердикт, при `question` — новый ход с запуском в момент подтверждения).
4. Новая подготовка заменяет прежний скрытый ход (прежний — `cancelled`, `prep_cancelled` с `reason: 'replaced'`).
5. Подготовки не было (сигнал `pause` не пришёл или вердикт на паузе был другим) — поведение как в T20.

**Проверки**
```ts
it('модель стартует на паузе, объявление — на конце реплики', async () => {
  piece('them', 'Что такое индекс?'); pause('them');
  expect(fake.calls).toHaveLength(1); expect(out).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(800); end('them');
  expect(out.at(-1)).toMatchObject({ text: 'Что такое индекс?', autoTriggered: true });
  const r = read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(2000);
  expect(joined(await r)).toBe('Ответ smart-model'); expect(fake.calls).toHaveLength(1);
  const m = events('answer')[0].marks; expect(m.request! < m.confirm!).toBe(true); expect(m.request! - m.pause!).toBeLessThan(50);
});
it('первые слова готовы к приходу клиента: накопленное отдаётся сразу', async () => {
  piece('them', 'Что такое индекс?'); pause('them'); await vi.advanceTimersByTimeAsync(800); end('them');
  const got: string[] = []; const r = meeting.ask('', []); (async () => { for await (const d of r) got.push(d); })();
  await vi.advanceTimersByTimeAsync(0); expect(got.length).toBeGreaterThan(0);
});
it('собеседник продолжил — подготовка отменена, клиент ничего не узнал', async () => {
  piece('them', 'Что такое индекс'); pause('them'); await vi.advanceTimersByTimeAsync(300);
  draft('them', 'и чем он'); 
  expect(fake.calls[0].aborted).toBe(true); expect(out).toHaveLength(0);
  expect(service().at(-1)).toMatchObject({ kind: 'prep_cancelled', data: { reason: 'speech' } }); expect(events('answer')).toHaveLength(0);
  piece('them', 'и чем он отличается от ключа?'); pause('them'); await vi.advanceTimersByTimeAsync(1000);
  expect(out.at(-1)).toMatchObject({ text: 'Что такое индекс и чем он отличается от ключа?', autoTriggered: true }); expect(fake.calls).toHaveLength(2);
});
it('подтверждение по таймеру через 1000 мс, если провайдер молчит', async () => {
  piece('them', 'Что такое индекс?'); pause('them');
  await vi.advanceTimersByTimeAsync(999); expect(out).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1); expect(out.at(-1)).toMatchObject({ autoTriggered: true });
});
it('таймер подтверждения настраивается', async () => {
  meeting = make({ confirmTimerMs: 400 }); piece('them', 'Что такое индекс?'); pause('them');
  await vi.advanceTimersByTimeAsync(400); expect(out.at(-1)).toMatchObject({ autoTriggered: true });
});
it('не вопрос на паузе — модель не вызывается', () => { piece('them', 'угу'); pause('them'); expect(fake.calls).toHaveLength(0); });
it('автоответ выключен — подготовки нет', () => {
  meeting.setAutoAnswer(false); piece('them', 'Что такое индекс?'); pause('them'); expect(fake.calls).toHaveLength(0);
});
it('подготовка не сбивает видимый ответ', async () => {
  fake.behaviors['smart-model'] = { firstTokenMs: 10, tokenMs: 500, text: 'долгий ответ из многих слов подряд' };
  const r1 = read(meeting.ask('Расскажи про GC', [])); await vi.advanceTimersByTimeAsync(600);
  piece('them', 'угу, а что ещё?'); pause('them'); await vi.advanceTimersByTimeAsync(200); draft('them', 'скажете');
  await vi.advanceTimersByTimeAsync(10_000);
  expect(joined(await r1)).toBe('долгий ответ из многих слов подряд');
});
```
`piece`, `pause`, `end`, `draft` — выдать соответствующий сигнал в дорожку (перед `piece` пишется звук).

**Шаги**
- [ ] Написать проверки
- [ ] Убедиться, что падают: модель стартует только на конце реплики
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`
- [ ] Коммит: `feat(node): speculative answer start on pause`

---

### T29. Гонка с запасной моделью

**Файлы**
- Изменить: `apps/node/src/engine/generation.ts`, `apps/node/src/config.ts` (`raceOnDeadline` по умолчанию `true`)
- Проверки: `apps/node/test/engine/race.test.ts`; проверки T18 остаются зелёными

**Правила** (проект 5.6; при `raceOnDeadline: true`)
- Если идущая модель не выдала первый фрагмент за свой `firstTokenDeadlineMs` — следующая запасная запускается
  **параллельно**, прежняя не обрывается. У запасной свой отсчёт; по его истечении запускается вторая запасная.
- Наружу идёт текст той модели, что первой выдала фрагмент; остальные обрываются в этот момент.
- Модель упала до первого фрагмента: если других идущих нет — следующая запускается сразу; если есть — ждём их.
- Все три упали — `failed`. После первого фрагмента — правила T18 (`cut`, без переключения).
- `hooks.onRequest` вызывается при запуске каждой модели; `fallbackIndex` результата — индекс победителя.

**Проверки** (лимит у всех моделей 3000 мс)
```ts
it('основная молчит — запасная стартует через 3 с и побеждает', async () => {
  fake.behaviors['smart-model'] = { hang: true }; const p = run(); await vi.advanceTimersByTimeAsync(2999);
  expect(fake.calls).toHaveLength(1); await vi.advanceTimersByTimeAsync(1); expect(fake.calls).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1000);
  expect((await p).result).toMatchObject({ outcome: 'done', model: 'fake-fast', fallbackIndex: 1 }); expect(fake.calls[0].aborted).toBe(true);
});
it('основная успела раньше запасной — побеждает основная', async () => {
  fake.behaviors['smart-model'] = { firstTokenMs: 3100 }; fake.behaviors['fast-model'] = { firstTokenMs: 300 };   // запасная выдаст на 3300
  const p = run(); await vi.advanceTimersByTimeAsync(5000);
  expect((await p).result).toMatchObject({ model: 'fake-smart', fallbackIndex: 0 }); expect(fake.calls[1].aborted).toBe(true);
});
it('запасная обогнала медленную основную', async () => {
  fake.behaviors['smart-model'] = { firstTokenMs: 3500 }; const p = run(); await vi.advanceTimersByTimeAsync(5000);
  expect((await p).result).toMatchObject({ model: 'fake-fast', fallbackIndex: 1 }); expect((await p).text).toBe('Ответ fast-model');
});
it('обе молчат — вторая запасная стартует через 6 с', async () => {
  fake.behaviors['smart-model'] = { hang: true }; fake.behaviors['fast-model'] = { hang: true }; const p = run();
  await vi.advanceTimersByTimeAsync(5999); expect(fake.calls).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1001); expect((await p).result).toMatchObject({ model: 'fake-backup', fallbackIndex: 2 });
});
it('основная упала до лимита — запасная стартует сразу', async () => {
  fake.behaviors['smart-model'] = { failBeforeFirst: true }; const p = run(); await vi.advanceTimersByTimeAsync(400);
  expect(fake.calls).toHaveLength(2); await vi.advanceTimersByTimeAsync(1000); expect((await p).result.fallbackIndex).toBe(1);
});
it('в тексте нет смеси двух моделей', async () => {
  fake.behaviors['smart-model'] = { firstTokenMs: 3290, text: 'AAA AAA' }; fake.behaviors['fast-model'] = { firstTokenMs: 300, text: 'BBB BBB' };
  const p = run(); await vi.advanceTimersByTimeAsync(6000); expect(['AAA AAA', 'BBB BBB']).toContain((await p).text);
});
```

**Шаги**
- [ ] Написать проверки
- [ ] Убедиться, что падают: запасная не стартует по времени
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`
- [ ] Коммит: `feat(node): hedged fallback on first-token deadline`

---

### T30. Проверка сомнительных реплик моделью

**Файлы**
- Создать: `apps/node/src/engine/classifier.ts`
- Изменить: `apps/node/src/engine/meeting.ts`
- Проверки: `apps/node/test/engine/classifier.test.ts`

**Интерфейсы — отдаёт**
```ts
export function classify(a: { text: string; fast: TextModel; providers: TextProviders; prompts: Prompts;
  timeoutMs: number; signal?: AbortSignal }): Promise<boolean>;      // true — вопрос
```

**Правила** (проект 5.3, пункт 2)
- Запрос: `system` — `classifier.md`, сообщение пользователя — текст реплики, `maxTokens: 3`, рассуждения выключены,
  модель — `snapshot.models.fast`.
- `true`, только если ответ начинается с `yes` или `да` (без учёта регистра). Срок `timeoutMs`, ошибка, любой
  другой ответ — `false`; запрос при этом обрывается.
- Встреча: вердикт `unsure` на паузе, автоответ включён, `classifierEnabled` → одновременно стартуют подготовка
  ответа и `classify`. `true` → вердикт реплики становится `question`, отметка `decision` — момент ответа
  проверки, дальше как в T28. `false` → подготовка отменяется, `prep_cancelled` с `reason: 'classifier'`, автоответа нет.
- Реплика закрылась раньше, чем пришёл ответ проверки, — выдача реплики клиенту ждёт ответа (не дольше остатка `timeoutMs`).
- `classifierEnabled: false` — сомнительные реплики автоответ не запускают, быстрая модель не вызывается.
- При `earlyStart: false` проверка запускается в момент подтверждения по тем же правилам.

**Проверки**
```ts
it.each([['yes', true], ['Да.', true], ['no', false], ['maybe', false]])('ответ «%s» → %s', async (text, want) => {
  fake.behaviors['fast-model'] = { firstTokenMs: 50, text }; const p = cls('Мы используем Kafka для очередей');
  await vi.advanceTimersByTimeAsync(400); expect(await p).toBe(want);
});
it('срок 400 мс и ошибка дают false, запрос оборван', async () => {
  fake.behaviors['fast-model'] = { hang: true }; const p = cls('x'); await vi.advanceTimersByTimeAsync(400);
  expect(await p).toBe(false); expect(fake.calls[0].aborted).toBe(true);
  fake.behaviors['fast-model'] = { failBeforeFirst: true }; expect(await cls('x')).toBe(false);
});
it('запрос проверки: инструкция, 3 токена, без рассуждений', async () => {
  const p = cls('текст'); await vi.advanceTimersByTimeAsync(400); await p;
  expect(fake.calls[0].req).toMatchObject({ system: prompts.classifier, maxTokens: 3, reasoning: 'off' });
});
it('сомнительная реплика, проверка «да» — объявление', async () => {
  fake.behaviors['fast-model'] = { firstTokenMs: 100, text: 'yes' };
  piece('them', 'Мы используем Kafka для очередей сообщений'); pause('them'); await vi.advanceTimersByTimeAsync(1000);
  expect(out.at(-1)).toMatchObject({ verdict: 'question', autoTriggered: true });
});
it('проверка «нет» — подготовка отменена', async () => {
  fake.behaviors['fast-model'] = { firstTokenMs: 100, text: 'no' };
  piece('them', 'Мы используем Kafka для очередей сообщений'); pause('them'); await vi.advanceTimersByTimeAsync(1000);
  expect(out.at(-1)).toMatchObject({ verdict: 'unsure', autoTriggered: false });
  expect(service().at(-1)).toMatchObject({ kind: 'prep_cancelled', data: { reason: 'classifier' } });
  expect(fake.calls.find((c) => c.model === 'smart-model')!.aborted).toBe(true);
});
it('реплика закрылась раньше ответа проверки — выдача ждёт', async () => {
  fake.behaviors['fast-model'] = { firstTokenMs: 300, text: 'yes' };
  piece('them', 'Мы используем Kafka для очередей сообщений'); pause('them'); await vi.advanceTimersByTimeAsync(100); end('them');
  expect(out).toHaveLength(0); await vi.advanceTimersByTimeAsync(250); expect(out.at(-1)).toMatchObject({ autoTriggered: true });
});
it('проверка выключена — быстрая модель не вызывается', async () => {
  meeting = make({ classifierEnabled: false }); piece('them', 'Мы используем Kafka для очередей сообщений'); pause('them');
  await vi.advanceTimersByTimeAsync(1000); expect(fake.calls).toHaveLength(0); expect(out.at(-1)).toMatchObject({ autoTriggered: false });
});
```

**Шаги**
- [ ] Написать проверки
- [ ] Убедиться, что падают: модуля нет
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`
- [ ] Коммит: `feat(node): model check for uncertain utterances`

---

### T31. Два ответа сразу

**Файлы**
- Изменить: `apps/node/src/engine/generation.ts`, `apps/node/src/engine/meeting.ts`
- Проверки: `apps/node/test/engine/dual.test.ts`

**Интерфейсы — отдаёт**
```ts
export const DUAL_SEPARATOR = '\n\n---\n\n';
export function generateDual(a: { short: { model: TextModel; body: { system: string; messages: ChatMessage[]; maxTokens: number } };
  main: { choice: TextChoice; body: { system: string; messages: ChatMessage[] } };
  providers: TextProviders; signal: AbortSignal; hooks: GenerationHooks; raceOnDeadline: boolean }): Promise<GenerationResult>;
```

**Правила** (проект 5.7)
- Действует при `snapshot.settings.dualAnswer` для ходов `auto` и `ask`. Ходы `text` и `screenshot` — всегда один ответ.
- Оба запроса стартуют одновременно: короткий — `snapshot.models.fast` с инструкцией `short.md` и
  `maxTokens: shortMaxTokens`, без запасных; подробный — как обычно (`generate`).
- Наружу: сначала фрагменты короткого. Когда короткий закончился и выдал текст — `DUAL_SEPARATOR`, затем
  накопленные и дальнейшие фрагменты подробного. Короткий упал или пуст — разделителя нет, сразу подробный.
- `hooks.onFirst` — первый фрагмент любого из двух.
- Результат — результат подробного. Исключение: подробный `failed`, а короткий выдал текст → исход `cut`.

**Проверки**
```ts
it('короткий, разделитель, подробный', async () => {
  fake.behaviors['fast-model'] = { firstTokenMs: 100, text: 'Кратко.' }; fake.behaviors['smart-model'] = { firstTokenMs: 150, text: 'Подробно и долго.' };
  const p = runDual(); await vi.advanceTimersByTimeAsync(3000);
  expect((await p).text).toBe('Кратко.' + DUAL_SEPARATOR + 'Подробно и долго.'); expect(fake.calls.map((c) => c.startedAt)).toEqual([0, 0]);
});
it('короткий запрос: инструкция short и лимит 120 токенов', async () => {
  const p = runDual(); await vi.advanceTimersByTimeAsync(3000); await p;
  expect(fake.calls.find((c) => c.model === 'fast-model')!.req.maxTokens).toBe(120);
});
it('короткий упал — только подробный, без разделителя', async () => {
  fake.behaviors['fast-model'] = { failBeforeFirst: true }; const p = runDual(); await vi.advanceTimersByTimeAsync(3000);
  expect((await p).text).toBe('Ответ smart-model');
});
it('подробный недоступен, короткий есть — исход cut', async () => {
  fake.behaviors['fast-model'] = { text: 'Кратко.' };
  for (const m of ['smart-model', 'backup-model', 'backup2-model']) fake.behaviors[m] = { failBeforeFirst: true };
  const p = runDual({ main: choiceOf('smart-model', 'backup-model', 'backup2-model') }); await vi.advanceTimersByTimeAsync(10_000);
  expect((await p).result.outcome).toBe('cut'); expect((await p).text.startsWith('Кратко.')).toBe(true);
});
it('встреча: настройка включает два ответа только для автоответа и «Спросить»', async () => {
  meeting = make({ dualAnswer: true }); say('them', 'Что такое индекс?'); read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(3000);
  expect(fake.calls).toHaveLength(2);
  read(meeting.ask('Объясни короче', [])); await vi.advanceTimersByTimeAsync(3000); expect(fake.calls).toHaveLength(3);
});
```
`choiceOf(a, b, c)` — выбор моделей с основной `a` и запасными `b`, `c`; в четвёртой проверке короткая модель
в него не входит, поэтому падает только подробный ответ.

**Шаги**
- [ ] Написать проверки
- [ ] Убедиться, что падают: функции нет
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`
- [ ] Коммит: `feat(node): dual short and detailed answers`

---

### T32. Пробные замеры моделей

**Файлы**
- Создать: `apps/node/src/engine/probes.ts`
- Изменить: `apps/node/src/main.ts`
- Проверки: `apps/node/test/engine/probes.test.ts`

**Интерфейсы — отдаёт**
```ts
export function startProbes(a: { core: CoreApi; text: TextProviders; config: Pick<EngineConfig, 'probeIntervalMs'>; log: Logger }):
  { runOnce(): Promise<void>; stop(): void };
```

**Правила** (проект 6)
- `runOnce`: `core.catalog()`; для каждой включённой модели вида `text` и `vision` (одна проба на пару
  провайдер + модель) — запрос `system: 'Reply with one word.'`, сообщение `ping`, `maxTokens: 5`, срок 30 с;
  измеряется время до первого фрагмента; запрос обрывается после первого фрагмента. Одновременно не больше трёх проб.
- Результаты одной пачкой уходят в `core.pushLatency`. Модель не ответила — пропускается, в журнал — ключ модели
  и причина без текста. Недоступное ядро — ошибок наружу нет.
- Первый запуск через 60 с после старта узла, далее каждые `probeIntervalMs`.
- Медиану по пробам и реальным ответам считает задача ядра из T12; `catalog list` (T13) её показывает.

**Проверки**
```ts
it('проба меряет время первых слов каждой включённой модели', async () => {
  fake.behaviors['smart-model'] = { firstTokenMs: 900 }; fake.behaviors['fast-model'] = { firstTokenMs: 400 };
  const p = probes.runOnce(); await vi.advanceTimersByTimeAsync(2000); await p;
  expect(core.latency.map((s) => [s.model, s.firstTokenMs]).sort()).toEqual(expect.arrayContaining([['fake-fast', 400], ['fake-smart', 900]]));
  expect(core.latency.some((s) => s.model === 'fake-speech')).toBe(false);
});
it('запрос пробы короткий и обрывается после первого фрагмента', async () => {
  const p = probes.runOnce(); await vi.advanceTimersByTimeAsync(2000); await p;
  expect(fake.calls[0].req).toMatchObject({ maxTokens: 5 }); expect(fake.calls.every((c) => c.aborted)).toBe(true);
});
it('молчащая модель пропущена через 30 с, остальные записаны', async () => {
  fake.behaviors['backup-model'] = { hang: true }; const p = probes.runOnce(); await vi.advanceTimersByTimeAsync(31_000); await p;
  expect(core.latency.some((s) => s.model === 'fake-backup')).toBe(false); expect(core.latency.length).toBeGreaterThan(0);
});
it('недоступное ядро не роняет пробы', async () => { core.failing = true; await expect(probes.runOnce()).resolves.toBeUndefined(); });
it('расписание: через 60 с и далее каждые 30 минут', async () => {
  const spy = vi.spyOn(core, 'catalog'); const p = startProbes({ core, text, config: { probeIntervalMs: 1_800_000 }, log });
  await vi.advanceTimersByTimeAsync(59_000); expect(spy).toHaveBeenCalledTimes(0);
  await vi.advanceTimersByTimeAsync(2_000); expect(spy).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1_800_000); expect(spy).toHaveBeenCalledTimes(2); p.stop();
});
```

**Шаги**
- [ ] Написать проверки
- [ ] Убедиться, что падают: модуля нет
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`
- [ ] Проверка вручную на локальном стенде: после первого запуска проб `npm run admin -- catalog list` показывает медианы
- [ ] Коммит: `feat(node): scheduled model latency probes`
