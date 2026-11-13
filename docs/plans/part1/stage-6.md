# Этап 6. Скриншоты (T33)

Итог этапа: скриншот и несколько скриншотов из клиента уходят модели картинкой, файлы сохраняются в ядре
вне пути ответа.

---

### T33. Запросы с картинками

**Файлы**
- Изменить: `apps/node/src/engine/meeting.ts`, `apps/node/src/compat/handlers/answer.ts`
- Проверки: `apps/node/test/engine/screenshot.test.ts`, `apps/node/test/compat/images.test.ts`

**Интерфейсы:** `ImageIn`, `Meeting.ask(text, images)`, `CoreApi.saveFile` — уже определены.

**Правила** (проект 5.8)
- `SendImage { sessionId, imageData, imageFormat }` → `engine.ask` с `text: ''` и одной картинкой.
  `SendImages { sessionId, images[], text }` → `engine.ask` с текстом и картинками; пустой список картинок —
  обычный текстовый запрос.
- `imageFormat`: `jpeg`, `jpg` → `image/jpeg`; `png` → `image/png`; иное — код 3, текст `Неподдерживаемый формат изображения`.
- Больше `maxImages` картинок — код 3, `Слишком много изображений`. Картинка больше `maxImageBytes` — код 3,
  `Изображение слишком большое`. Пустая картинка — код 3.
- `Meeting.ask` с картинками: новый видимый ход `screenshot` с вопросом `text`; модель — `snapshot.models.vision`;
  инструкция `screenshot.md`; прежние видимый и скрытый ходы вытесняются. Режим «два ответа» не применяется.
- Запрос к модели уходит сразу. Сохранение файлов (`core.saveFile` на каждую картинку) идёт параллельно
  и ответ его не ждёт.
- Событие `request` (`screenshot`) пишется, когда сохранения завершились или прошло 3 с, — с ключами тех
  файлов, что успели сохраниться. Событие `answer` этого хода пишется после события `request`.
- Сбой сохранения: в журнал — без содержимого; ответ пользователю не затрагивается.

**Проверки**
```ts
// engine/screenshot.test.ts
it('картинки уходят модели для скриншотов с инструкцией screenshot', async () => {
  const r = read(meeting.ask('Реши задачу', [jpeg(1), jpeg(2)])); await vi.advanceTimersByTimeAsync(3000);
  expect(joined(await r)).toBe('Ответ vision-model');
  const parts = fake.calls[0].req.messages[0].parts;
  expect(parts.map((p) => p.type)).toEqual(['text', 'image', 'image']); expect((parts[0] as any).text).toContain(prompts.screenshot);
});
it('сохранение файлов не задерживает первые слова', async () => {
  core.saveDelayMs = 2000; const got: string[] = []; const r = meeting.ask('', [jpeg(1)]); (async () => { for await (const d of r) got.push(d); })();
  await vi.advanceTimersByTimeAsync(400); expect(got.length).toBeGreaterThan(0);
});
it('событие запроса содержит ключи файлов и идёт раньше события ответа', async () => {
  read(meeting.ask('', [jpeg(1), jpeg(2)])); await vi.advanceTimersByTimeAsync(5000);
  expect(sink.map((e) => e.type)).toEqual(['request', 'answer']);
  expect(events('request')[0]).toMatchObject({ kind: 'screenshot', fileKeys: [expect.any(String), expect.any(String)] });
});
it('ядро недоступно — ответ есть, ключей нет', async () => {
  core.failing = true; const r = read(meeting.ask('', [jpeg(1)])); await vi.advanceTimersByTimeAsync(5000);
  expect(joined(await r)).toBe('Ответ vision-model'); expect(events('request')[0].fileKeys).toEqual([]);
});
it('сохранение дольше 3 с — событие уходит с тем, что успело', async () => {
  core.saveDelayMs = 10_000; read(meeting.ask('', [jpeg(1)])); await vi.advanceTimersByTimeAsync(3100);
  expect(events('request')[0].fileKeys).toEqual([]);
});
it('скриншот вытесняет идущий автоответ; два ответа не применяются', async () => {
  meeting = make({ dualAnswer: true }); say('them', 'Что такое индекс?'); const r1 = read(meeting.ask('', [])); await vi.advanceTimersByTimeAsync(50);
  read(meeting.ask('', [jpeg(1)])); await vi.advanceTimersByTimeAsync(5000); await r1;
  expect(events('answer').map((e) => e.outcome)).toEqual(['superseded', 'done']);
  expect(fake.calls.filter((c) => c.model === 'vision-model')).toHaveLength(1);
});
// compat/images.test.ts — настоящий gRPC, клиент из бандла
it('SendImage с картинкой 3 МБ проходит', async () => {
  expect(await collect(s.client.sendImage({ sessionId: s.id, imageData: Buffer.alloc(3_000_000, 1), imageFormat: 'jpeg', ragEnabled: false })))
    .toEqual({ text: 'Ответ vision-model', error: null });
});
it('SendImages с текстом и двумя картинками', async () => {
  const r = await collect(s.client.sendImages({ sessionId: s.id, text: 'Что на экране?', ragEnabled: false,
    images: [{ imageData: Buffer.alloc(10, 1), imageFormat: 'jpeg' }, { imageData: Buffer.alloc(10, 1), imageFormat: 'jpeg' }] }));
  expect(r.error).toBeNull(); expect(fakeText.calls.at(-1)!.req.messages[0].parts).toHaveLength(3);
});
it('ограничения: формат, число, размер, пустая', async () => {
  const img = (n: number, f = 'jpeg') => ({ imageData: Buffer.alloc(n, 1), imageFormat: f });
  expect((await grpcErr(s.client.sendImage({ sessionId: s.id, ...img(10, 'gif') }))).code).toBe(3);
  expect((await grpcErr(s.client.sendImages({ sessionId: s.id, text: '', images: Array.from({ length: 6 }, () => img(10)) }))).code).toBe(3);
  expect((await grpcErr(s.client.sendImage({ sessionId: s.id, ...img(10_485_761) }))).code).toBe(3);
  expect((await grpcErr(s.client.sendImage({ sessionId: s.id, ...img(0) }))).code).toBe(3);
});
it('SendImages без картинок — обычный текстовый запрос', async () => {
  expect(await collect(s.client.sendImages({ sessionId: s.id, text: 'Привет', images: [], ragEnabled: false })))
    .toEqual({ text: 'Ответ smart-model', error: null });
});
```
`core.saveDelayMs` — добавить в `MemoryCore`: задержка `saveFile`.

**Шаги**
- [ ] Написать проверки
- [ ] Убедиться, что падают: запрос с картинками отклоняется
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`
- [ ] Проверка вручную настоящим клиентом: скриншот и режим нескольких скриншотов; при наличии ключей — на настоящей модели
- [ ] Коммит: `feat(node): screenshot requests with background file storage`
