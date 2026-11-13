# Этап 4. Настоящие провайдеры и отчёт о скорости (T25–T27)

Итог этапа: узел работает с Deepgram и с агрегатором моделей; по каждому ответу в ядре лежат все отметки
времени, команда администратора печатает отчёт о скорости.

Код пишется по документации провайдеров и проверяется на локальных подставных серверах. Живые проверки
помечены и выполняются, когда появятся ключи; без ключей они пропускаются.

Перед началом каждой задачи этапа исполнитель сверяет названия параметров и вид сообщений с действующей
документацией провайдера: в плане они записаны по состоянию на дату проекта.

---

### T25. Распознавание через Deepgram

**Файлы**
- Создать: `apps/node/src/providers/speech-deepgram.ts`
- Изменить: `apps/node/src/providers/registry.ts`, `.env.example`
- Проверки: `apps/node/test/providers/deepgram.test.ts`, `apps/node/test/providers/deepgram.live.test.ts`

**Интерфейсы — отдаёт**
```ts
export class DeepgramSpeech implements SpeechProvider {
  constructor(a: { apiKey: string; url?: string; config: Pick<EngineConfig, 'pauseMs' | 'utteranceEndMs'>; log: Logger });
}
```

**Правила**
- Соединение: WebSocket `wss://api.deepgram.com/v1/listen` (адрес меняется параметром `url`), заголовок
  `Authorization: Token <ключ>`. Параметры запроса: `model=<модель из снимка>`, `language=multi`,
  `encoding=linear16`, `sample_rate=16000`, `channels=1`, `interim_results=true`, `endpointing=<pauseMs>`,
  `utterance_end_ms=<utteranceEndMs>`, `smart_format=true`, `punctuate=true`, `vad_events=true`,
  по одному `keyterm=<термин>` на каждый термин контекста.
- Сообщения провайдера → сигналы:

  | Сообщение | Сигнал |
  |---|---|
  | `Results`, `is_final: false`, текст не пуст | `draft` |
  | `Results`, `is_final: true`, текст не пуст | `piece`: текст и `confidence` первой альтернативы; `startSec` — начало первого слова, `endSec` — конец последнего |
  | `Results`, `speech_final: true` | `pause` (после `piece`, если он был в том же сообщении) |
  | `UtteranceEnd` | `utterance_end` |
  | закрытие или ошибка сокета не по нашему `close()` | `closed` с ошибкой |

- Звук, записанный до открытия сокета, копится (не больше 5 с) и уходит первым.
- Если звук не писали 5 с — раз в 5 с уходит текстовое сообщение `{"type":"KeepAlive"}`.
- `close()`: `{"type":"CloseStream"}`, затем закрытие сокета; сигнал `closed` без ошибки.
- `registry.ts`: `SPEECH_PROVIDER=deepgram` требует `DEEPGRAM_API_KEY`, иначе узел не стартует с понятной ошибкой.

**Проверки** (локальный WebSocket-сервер играет роль провайдера)
```ts
it('строка запроса и заголовок', async () => {
  const s = open({ model: 'nova-3', terms: ['goroutine', 'Kafka'] }); const req = await server.nextConnection();
  const q = new URL(req.url, 'ws://x').searchParams;
  expect(Object.fromEntries([...q].filter(([k]) => k !== 'keyterm'))).toEqual({ model: 'nova-3', language: 'multi', encoding: 'linear16',
    sample_rate: '16000', channels: '1', interim_results: 'true', endpointing: '200', utterance_end_ms: '1000',
    smart_format: 'true', punctuate: 'true', vad_events: 'true' });
  expect(q.getAll('keyterm')).toEqual(['goroutine', 'Kafka']); expect(req.headers.authorization).toBe('Token test-key');
});
it('сообщения провайдера превращаются в сигналы', async () => {
  const s = open({}); const c = await server.nextConnection();
  c.send(results({ is_final: false, transcript: 'как' }));
  c.send(results({ is_final: true, speech_final: true, transcript: 'Как дела?', confidence: 0.9, words: [{ start: 1.2, end: 1.5 }, { start: 1.5, end: 2.0 }] }));
  c.send({ type: 'UtteranceEnd' }); await settle();
  expect(signals).toEqual([{ kind: 'draft', text: 'как' },
    { kind: 'piece', text: 'Как дела?', confidence: 0.9, startSec: 1.2, endSec: 2.0 }, { kind: 'pause' }, { kind: 'utterance_end' }]);
});
it('пустой окончательный результат с speech_final даёт только паузу', async () => {
  open({}); const c = await server.nextConnection(); c.send(results({ is_final: true, speech_final: true, transcript: '' })); await settle();
  expect(signals).toEqual([{ kind: 'pause' }]);
});
it('звук до открытия сокета не теряется', async () => {
  server.delayAccept(200); const s = open({}); s.write(Buffer.alloc(3200, 1)); const c = await server.nextConnection();
  expect((await c.nextBinary()).length).toBe(3200);
});
it('в тишине уходит KeepAlive, close шлёт CloseStream', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'setTimeout', 'Date'] }); const s = open({}); const c = await server.nextConnection();
  await vi.advanceTimersByTimeAsync(5100); expect(c.texts()).toContain('{"type":"KeepAlive"}');
  s.close(); await settle(); expect(c.texts().at(-1)).toBe('{"type":"CloseStream"}');
  expect(signals.at(-1)).toEqual({ kind: 'closed' });
});
it('обрыв со стороны провайдера — closed с ошибкой', async () => {
  open({}); (await server.nextConnection()).terminate(); await settle();
  expect(signals.at(-1)).toMatchObject({ kind: 'closed', error: expect.any(Error) });
});
// deepgram.live.test.ts — только при DEEPGRAM_API_KEY и LIVE_WAV (запись вопроса, WAV 16 кГц моно)
it.skipIf(!live)('живой провайдер: запись даёт куски, паузу и конец реплики', async () => {
  const got = await playLive(process.env.LIVE_WAV!);
  expect(got.filter((s) => s.kind === 'piece').length).toBeGreaterThan(0);
  expect(got.map((s) => s.kind)).toEqual(expect.arrayContaining(['pause', 'utterance_end']));
});
```

**Шаги**
- [ ] Сверить параметры и сообщения с документацией провайдера; расхождения поправить в таблице этой задачи
- [ ] Написать проверки
- [ ] Убедиться, что падают: модуля нет
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`; при наличии ключа — `DEEPGRAM_API_KEY=… LIVE_WAV=… npx vitest run apps/node/test/providers/deepgram.live.test.ts`
- [ ] Коммит: `feat(node): deepgram speech provider`

---

### T26. Текстовые модели через OpenAI-совместимый API

**Файлы**
- Создать: `apps/node/src/providers/text-openai.ts`, `apps/node/src/scripts/check-catalog.ts`, `config/catalog.yaml`
- Изменить: `apps/node/src/providers/registry.ts`, `apps/node/src/engine/meeting.ts` (прогрев), `.env.example`
- Проверки: `apps/node/test/providers/openai.test.ts`, `apps/node/test/providers/openai.live.test.ts`

**Интерфейсы — отдаёт**
```ts
export class OpenAiText implements TextProvider {
  constructor(a: { baseUrl: string; apiKey: string; log: Logger });
  stream(req: TextRequest): AsyncIterable<TextEvent>;
  warm(): Promise<void>;                       // открывает соединение; ошибок не бросает
}
export function reasoningParam(r: Reasoning): object;      // единственное место, где уровень рассуждений переводится в поля запроса
```

**Правила**
- Запрос: `POST <baseUrl>/chat/completions`, заголовок `Authorization: Bearer <ключ>`, тело
  `{ model, stream: true, stream_options: { include_usage: true }, max_tokens?, messages, ...reasoningParam(r) }`.
- `messages`: первое — `{ role: 'system', content: system }`; далее сообщения запроса; часть-текст —
  `{ type: 'text', text }`, часть-картинка — `{ type: 'image_url', image_url: { url: 'data:<mime>;base64,<данные>' } }`.
- `reasoningParam`: `off` → `{ reasoning: { enabled: false } }`; `low | medium | high` → `{ reasoning: { effort } }`.
  Формат — агрегатора; сверить с его документацией и живой проверкой.
- Ответ — поток SSE: из `choices[0].delta.content` — `delta` (пустые пропускаются); из `usage` — `usage`
  (`prompt_tokens`, `completion_tokens`); `[DONE]` завершает.
- Статус не 2xx — ошибка с кодом статуса в сообщении; тело ответа в журнал не пишется.
- Отмена сигналом закрывает HTTP-запрос. Соединения постоянные (keep-alive 60 с).
- `warm()` — `GET <baseUrl>/models`; встреча вызывает `warm()` у провайдеров своих моделей при создании
  и не ждёт результата.
- `registry.ts`: имя провайдера `X` из каталога (кроме `fake`) → переменные `PROVIDER_<X>_URL`, `PROVIDER_<X>_KEY`
  (имя — заглавными, всё кроме букв и цифр — `_`). Нет переменных — ошибка при первом обращении с названием переменной.
- `config/catalog.yaml` — боевой каталог: одна модель речи (`deepgram`, `nova-3`), 6–8 быстрых текстовых
  моделей и 2–3 модели для скриншотов у провайдера `openrouter`, у каждой две запасные от других разработчиков.
  Ориентир по составу — таблица в `research/sobes-tech.md`, раздел 3.4; имена берутся из списка моделей агрегатора.
- `check-catalog.ts <файл>`: для каждой текстовой записи проверяет, что имя есть в `GET <baseUrl>/models`;
  печатает отсутствующие, код выхода 1 при любой отсутствующей.

**Проверки** (локальный HTTP-сервер играет роль агрегатора)
```ts
it('тело запроса: system, текст, картинка, рассуждения, лимит', async () => {
  await collect(provider.stream(req({ model: 'vendor/m', reasoning: 'off', system: 'S', maxTokens: 120,
    messages: [{ role: 'user', parts: [{ type: 'text', text: 'T' }, { type: 'image', mime: 'image/jpeg', data: Buffer.from([255, 216]) }] }] })));
  expect(server.lastBody).toEqual({ model: 'vendor/m', stream: true, stream_options: { include_usage: true }, max_tokens: 120,
    reasoning: { enabled: false },
    messages: [{ role: 'system', content: 'S' },
      { role: 'user', content: [{ type: 'text', text: 'T' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9g=' } }] }] });
  expect(server.lastHeaders.authorization).toBe('Bearer test-key');
});
it('поток: фрагменты и расход', async () => {
  server.reply(['{"choices":[{"delta":{"content":"При"}}]}', '{"choices":[{"delta":{"content":""}}]}', '{"choices":[{"delta":{"content":"вет"}}]}',
    '{"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2}}', '[DONE]']);
  expect(await collect(provider.stream(req({})))).toEqual([{ type: 'delta', text: 'При' }, { type: 'delta', text: 'вет' }, { type: 'usage', in: 10, out: 2 }]);
});
it('статус 500 — ошибка до первых слов; обрыв сокета — ошибка после части текста', async () => {
  server.status(500); await expect(collect(provider.stream(req({})))).rejects.toThrow(/500/);
  server.status(200); server.replyThenDestroy(['{"choices":[{"delta":{"content":"нач"}}]}']);
  const got: TextEvent[] = []; await expect((async () => { for await (const e of provider.stream(req({}))) got.push(e); })()).rejects.toThrow();
  expect(got).toEqual([{ type: 'delta', text: 'нач' }]);
});
it('отмена закрывает запрос на стороне сервера', async () => {
  server.hang(); const ac = new AbortController(); const p = collect(provider.stream(req({ signal: ac.signal }))).catch(() => {});
  await server.nextRequest(); ac.abort(); await p; expect(await server.closedByClient()).toBe(true);
});
it('второй запрос идёт по тому же соединению', async () => {
  await collect(provider.stream(req({}))); await collect(provider.stream(req({}))); expect(server.connections).toBe(1);
});
it('нет переменных провайдера — ошибка с названием переменной', () => {
  expect(() => createProviders({}).text('openrouter')).toThrow(/PROVIDER_OPENROUTER_URL/);
});
// openai.live.test.ts — только при PROVIDER_OPENROUTER_KEY
it.skipIf(!live)('живой агрегатор: модель по умолчанию отвечает, первые слова быстрее 5 с', async () => {
  const t0 = Date.now(); let first = 0; let text = '';
  for await (const e of provider.stream(req({ model: defaultTextModel, messages: user('Скажи «да».') }))) if (e.type === 'delta') { first ||= Date.now() - t0; text += e.text; }
  expect(text.length).toBeGreaterThan(0); expect(first).toBeLessThan(5000);
});
```

**Шаги**
- [ ] Сверить формат запроса, поле рассуждений и вид потока с документацией агрегатора
- [ ] Написать проверки
- [ ] Убедиться, что падают: модуля нет
- [ ] Реализовать; составить `config/catalog.yaml`
- [ ] `npm test`, `npm run typecheck`; при наличии ключа — живая проверка и `npx tsx apps/node/src/scripts/check-catalog.ts config/catalog.yaml`
- [ ] Коммит: `feat(node): openai-compatible text provider and production catalog`

---

### T27. Отметки времени целиком и отчёт о скорости

**Файлы**
- Изменить: `apps/core/src/latency.ts`, `apps/core/src/cli.ts`, `apps/node/src/compat/http.ts`
- Проверки: `apps/core/test/latency-report.test.ts`, `tools/testclient/test/marks.test.ts`

**Интерфейсы — отдаёт**
```ts
type Step = 'pause' | 'decision' | 'request' | 'modelFirst' | 'confirm' | 'clientFirst';
export interface LatencyRow { model: string; answers: number; totalP50: number | null; totalP90: number | null;
  steps: Record<Step, { p50: number; p90: number } | null>; overheadP95: number | null }
export function latencyReport(db: Db, a: { from: Date; to: Date }): Promise<{ rows: LatencyRow[]; announced: number; prepCancelled: number }>;
```

**Правила**
- В отчёт входят события `answer` с исходом `done` или `cut` и отметкой `speechEnd` (то есть автоответы), по моделям.
- `total` — `clientFirst − speechEnd`; шаг — `<шаг> − speechEnd`; перцентили — по ближайшему рангу; миллисекунды, целые.
- `overhead` — собственная добавка узла: `request − T`, где `T` — самая поздняя из отметок `pause` и `confirm`,
  не превышающая `request`.
- `announced` — число событий `request` вида `auto`; `prepCancelled` — число служебных событий `prep_cancelled` за период.
- Команда `latency report [--days N]` (по умолчанию 7): таблица по моделям (ответов, медиана и 90-й перцентиль
  итога и каждого шага, добавка узла) и строка «отменённых подготовок: X из Y» (`Y = announced + prepCancelled`).
- `GET /healthz` узла: `{ ok: true, meetings: <число>, core: 'ok' | 'down', outbox: <размер очереди> }`;
  `core` — по результату последнего обращения к ядру.

**Проверки**
```ts
it('отчёт: итог, шаги, добавка узла', async () => {
  await ingestEvents(db, [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000].map((d, i) =>
    answer(m, { model: 'fake-smart', outcome: 'done', id: i, marks: { speechEnd: 0, pause: 300, request: 310 + i, modelFirst: 900, confirm: 1100, clientFirst: 1200 + d, end: 3000 } })), t0);
  const { rows } = await latencyReport(db, { from: plus(-60), to: plus(60) });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ model: 'fake-smart', answers: 10, totalP50: 1700, totalP90: 2100, overheadP95: 19 });
  expect(rows[0].steps.pause).toEqual({ p50: 300, p90: 300 });
});
it('ответы без speechEnd и неудачные в отчёт не входят', async () => {
  await ingestEvents(db, [answer(m, { model: 'x', outcome: 'done', marks: { request: 1, modelFirst: 2, clientFirst: 3 } }),
                          answer(m, { model: 'x', outcome: 'failed', marks: { speechEnd: 0, clientFirst: 5 } })], t0);
  expect((await latencyReport(db, { from: plus(-60), to: plus(60) })).rows).toEqual([]);
});
it('доля отменённых подготовок', async () => {
  await ingestEvents(db, [request(m, 'auto'), request(m, 'auto'), request(m, 'ask'), service(m, 'prep_cancelled')], t0);
  expect(await latencyReport(db, { from: plus(-60), to: plus(60) })).toMatchObject({ announced: 2, prepCancelled: 1 });
});
it('команда печатает строку по модели и строку отмен', async () => {
  const { out, code } = await run('latency', 'report', '--days', '1');
  expect(code).toBe(0); expect(out.join('\n')).toMatch(/fake-smart[\s\S]*отменённых подготовок: 1 из 3/);
});
// marks.test.ts — сквозная, подставные провайдеры
it('у автоответа в ядре есть все отметки и они идут по порядку', async () => {
  const feed = await runScenario(); const m = feed.find((e) => e.type === 'answer')!.marks;
  for (const k of ['speechEnd', 'pause', 'decision', 'request', 'modelFirst', 'confirm', 'clientFirst', 'end'] as const) expect(m[k]).toBeTypeOf('number');
  expect(m.speechEnd! <= m.pause! && m.pause! <= m.decision! && m.request! <= m.modelFirst! && m.clientFirst! <= m.end!).toBe(true);
});
it('healthz узла сообщает о ядре', async () => {
  expect(await (await fetch(httpUrl + '/healthz')).json()).toMatchObject({ ok: true, meetings: 0, core: 'ok' });
});
```

**Шаги**
- [ ] Написать проверки
- [ ] Убедиться, что падают: функции отчёта нет
- [ ] Реализовать; недостающие отметки доставить в движке
- [ ] `npm test`, `npm run typecheck`
- [ ] При наличии ключей: встреча настоящим клиентом на настоящих провайдерах, затем `npm run admin -- latency report --days 1`;
      цифры записать в `docs/reports/speed-baseline.md` — это база для сравнения в этапе 5
- [ ] Коммит: `feat: complete answer timing marks and latency report`
