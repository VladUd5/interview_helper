# Этап 7. Надёжность и нагрузка (T34–T36)

Итог этапа: встреча переживает перезапуск узла и недоступность ядра; один узел держит 30 встреч, и это
подтверждено прогоном с числами.

---

### T34. Восстановление встречи после перезапуска узла

**Файлы**
- Изменить: `apps/node/src/engine/engine.ts`, `apps/node/src/engine/meeting.ts`
- Изменить: `packages/shared/src/events.ts` (служебный вид `auto_answer`), `apps/core/src/meetings.ts`, `apps/node/src/core/memory-core.ts`
- Проверки: `apps/node/test/engine/restore.test.ts`, `tools/testclient/test/restart.test.ts`; набор `coreContract` дополняется

**Правила** (проект 5.11)
- `attachLane`, `ask`, `setAutoAnswer` для встречи, которой нет в памяти: `core.resumeMeeting(id)`. Одновременные
  обращения к одной встрече делают один вызов ядра.
- `snapshot.userId` не совпал с вызывающим — `EngineError('session_not_active')`. `CoreError('not_resumable')` —
  тоже `session_not_active`. `CoreError('unavailable')` пробрасывается (клиент получит код 14 и повторит попытку).
- Встреча создаётся с `history`: реплики восстанавливают ленту и вердикты, пары запрос–ответ с исходом `done`
  и `cut` — «предыдущие вопросы». Служебное событие `meeting_open` при восстановлении не пишется повторно;
  пишется `lane_reconnect` с `data: { reason: 'node_restart' }`.
- Состояние автоответа: `meeting_open` несёт `data: { autoAnswer }`; каждое `setAutoAnswer` пишет служебное
  событие `auto_answer` с `data: { on }`. `resumeMeeting` в ядре, помимо последних 200 событий ленты, возвращает
  последнее служебное событие видов `meeting_open` и `auto_answer`; встреча берёт значение из более позднего.
- `openMeeting` с `resumeId` идёт тем же путём (клиент GhostGPT его не присылает).
- Предел `maxMeetings` действует и на восстановление.

**Проверки**
```ts
it('новый узел поднимает встречу из ядра и отвечает на прежний вопрос', async () => {
  const a = await engineA.openMeeting({ userId: 'u1', title: 't', autoAnswer: false });
  await sayOn(engineA, a.meetingId, 'them', 'Что такое индекс?'); await flushA();
  const got: UtteranceOut[] = [];
  await engineB.attachLane({ meetingId: a.meetingId, userId: 'u1', lane: 'them', onUtterance: (u) => got.push(u), onEnd() {} });
  const r = read(await engineB.ask({ meetingId: a.meetingId, userId: 'u1', text: '', images: [] })); await vi.advanceTimersByTimeAsync(3000);
  expect(joined(await r)).toBe('Ответ smart-model'); expect(lastRequest(coreEvents()).text).toBe('Что такое индекс?');
  expect(engineB.activeMeetings().map((m) => m.meetingId)).toEqual([a.meetingId]);
});
it('восстановлены предыдущие вопросы и состояние автоответа', async () => {
  const a = await engineA.openMeeting({ userId: 'u1', title: 't', autoAnswer: true });
  await sayOn(engineA, a.meetingId, 'them', 'Первый вопрос?'); await answerOn(engineA, a.meetingId);
  await engineA.setAutoAnswer({ meetingId: a.meetingId, userId: 'u1', on: false }); await flushA();
  await sayOn(engineB, a.meetingId, 'them', 'Второй вопрос?');
  expect(outB.at(-1)).toMatchObject({ autoTriggered: false });
  read(await engineB.ask({ meetingId: a.meetingId, userId: 'u1', text: '', images: [] })); await vi.advanceTimersByTimeAsync(3000);
  expect(textOf(fake.calls.at(-1)!.req)).toContain('В: Первый вопрос?');
});
it('две дорожки одновременно — одно обращение к ядру', async () => {
  const a = await engineA.openMeeting({ userId: 'u1', title: 't', autoAnswer: true }); await flushA(); const spy = vi.spyOn(core, 'resumeMeeting');
  await Promise.all(['me', 'them'].map((lane) => engineB.attachLane({ meetingId: a.meetingId, userId: 'u1', lane: lane as Lane, onUtterance() {}, onEnd() {} })));
  expect(spy).toHaveBeenCalledTimes(1);
});
it('закрытая встреча и чужой пользователь — session_not_active; ядро недоступно — unavailable', async () => {
  const a = await engineA.openMeeting({ userId: 'u1', title: 't', autoAnswer: true }); await flushA();
  await expect(engineB.ask({ meetingId: a.meetingId, userId: 'u2', text: 'x', images: [] })).rejects.toMatchObject({ code: 'session_not_active' });
  core.failing = true;
  await expect(engineB.ask({ meetingId: a.meetingId, userId: 'u1', text: 'x', images: [] })).rejects.toMatchObject({ code: 'unavailable' });
  core.failing = false; await engineA.closeActiveMeeting('u1');
  await expect(engineB.ask({ meetingId: a.meetingId, userId: 'u1', text: 'x', images: [] })).rejects.toMatchObject({ code: 'session_not_active' });
});
// coreContract — добавить
it('resumeMeeting возвращает последнее состояние автоответа');
// restart.test.ts — сквозная: узел, ядро, база, клиент из бандла
it('клиент переоткрывает аудиопотоки после перезапуска узла и получает автоответ', async () => {
  const sys = await startSystem({ script: [{ lane: 'them', atSec: 1, text: 'Первый вопрос?' }] });
  const c = await loggedIn(sys); const id = await c.createSession('t', true);
  let audio = c.openAudio(id); await c.play(audio, 'them', Buffer.alloc(32000 * 3)); await sys.flush();
  await sys.restartNode({ script: [{ lane: 'them', atSec: 1, text: 'Второй вопрос?' }] });
  audio = c.openAudio(id); const triggers: any[] = []; audio.onTranscript((t) => t.autoAiTriggered && triggers.push(t));
  await c.play(audio, 'them', Buffer.alloc(32000 * 3));
  expect(triggers.map((t) => t.text)).toEqual(['Второй вопрос?']);
  expect((await c.respondToTrigger(id, triggers[0].text)).error).toBeNull();
});
```

**Шаги**
- [ ] Написать проверки
- [ ] Убедиться, что падают: неизвестная встреча даёт `session_not_active`
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`
- [ ] Проверка вручную настоящим клиентом: перезапуск узла посреди встречи — клиент показывает переподключение и продолжает
- [ ] Коммит: `feat(node): restore meetings from core after node restart`

---

### T35. Работа при недоступном ядре

**Файлы**
- Изменить: по результатам проверок — `apps/node/src/compat/auth.ts`, `apps/node/src/main.ts`, `apps/node/src/engine/*`
- Проверки: `apps/node/test/compat/core-down.test.ts`

Задача проверяет анти-цель «недоступное ядро не останавливает и не задерживает ответы идущей встречи».
Поведение большей частью уже заложено; здесь оно закрепляется проверками, найденные отклонения исправляются.

**Правила**
- Идущая встреча при недоступном ядре: реплики, автоответ, запросы, скриншоты работают; события копятся
  в очереди и доходят после восстановления, по порядку и без дублей.
- `GetUserInfo` и проверка токена работают на закэшированных ключах.
- Новая встреча и вход при недоступном ядре — код 14.
- Узел стартует при недоступном ядре: ключи подписи запрашиваются с повтором (1, 2, 4… до 30 с); до их
  получения методы с токеном отвечают кодом 14, а не 16 — иначе клиент выбросит пользователя на экран входа.

**Проверки**
```ts
it('встреча продолжается, события доходят после восстановления ядра', async () => {
  const s = await session({ script: [{ lane: 'them', atSec: 0.5, text: 'Что такое индекс?' }] }); core.failing = true;
  const got = s.transcripts(); s.silence('interviewer', 2.5); const t = await got.next();
  expect(await collect(s.manual(''))).toEqual({ text: 'Ответ smart-model', error: null });
  expect((await call(s.client, 'getUserInfo', {})).user.email).toBe('user@mail.ru');
  const before = core.events.length; core.failing = false; await sleep(2500);
  expect(core.events.slice(before).filter((e) => e.type !== 'service').map((e) => e.type)).toEqual(['utterance', 'request', 'answer']);
});
it('ответ при недоступном ядре не медленнее обычного', async () => {
  const fast = await timeToFirstChunk({ coreDown: false }), slow = await timeToFirstChunk({ coreDown: true });
  expect(slow - fast).toBeLessThan(100);
});
it('новая встреча и вход при недоступном ядре — код 14', async () => {
  core.failing = true;
  expect((await call(authed, 'createSession', { title: 't' }).catch((e) => e)).code).toBe(14);
  expect((await call(anon, 'startEmailLogin', { email: 'user@mail.ru' }).catch((e) => e)).code).toBe(14);
});
it('узел стартует без ядра; до получения ключей — код 14, после — работа', async () => {
  const core2 = new MemoryCore(); core2.failing = true; const n = await startNode({ core: core2 });
  expect((await call(connect(n.addr, { token }).client, 'getUserInfo', {}).catch((e) => e)).code).toBe(14);
  core2.failing = false; await sleep(1500);
  expect((await call(connect(n.addr, { token: await tokenFrom(core2) }).client, 'getUserInfo', {})).user).toBeDefined();
});
```

**Шаги**
- [ ] Написать проверки
- [ ] Запустить; записать, какие падают
- [ ] Исправить отклонения
- [ ] `npm test`, `npm run typecheck`
- [ ] Коммит: `fix(node): keep meetings working while core is unavailable`

---

### T36. Показатели узла и прогон под нагрузкой

**Файлы**
- Создать: `apps/node/src/metrics.ts`, `tools/load/package.json`, `tools/load/src/main.ts`, `docs/reports/load.md`
- Изменить: `apps/node/src/compat/http.ts`, `apps/node/src/providers/speech-fake.ts`
- Проверки: `apps/node/test/metrics.test.ts`, `tools/load/test/smoke.test.ts`

**Интерфейсы — отдаёт**
```ts
// metrics.ts
export interface Metrics { meetings: number; lanes: number; audioChunksIn: number; audioBytesDropped: number;
  eventLoopDelayP99Ms: number; heapUsedMb: number; rssMb: number; outbox: number;
  overheadMs: { p50: number; p95: number } | null }
export function createMetrics(): { chunkIn(): void; bytesDropped(n: number): void; overhead(ms: number): void; read(a: { meetings: number; lanes: number; outbox: number }): Metrics };
// tools/load
// load --addr <хост:порт> [--secure] --meetings 30 --minutes 30 --metrics <адрес HTTP узла> --code 000000
```
- `GET /metrics` узла отдаёт `Metrics`. `eventLoopDelayP99Ms` — по `perf_hooks.monitorEventLoopDelay`, сбрасывается
  при каждом чтении. `overheadMs` — по последним 1000 автоответам, определение добавки — как в T27.
  `audioBytesDropped` — звук, отброшенный буфером дорожки при разрыве. Адрес не открывается наружу (T37).
- `FakeUtterance` получает необязательное поле `repeatEverySec`: реплика повторяется с этим шагом.
- Инструмент нагрузки: каждая виртуальная встреча — `TestClient` под почтой `load<N>@test.local`: вход,
  встреча, две дорожки тишины в реальном времени фрагментами по 100 мс, ответ на каждое объявление двумя
  запросами. Раз в 10 с читает `/metrics`. В конце печатает отчёт и возвращает код 0 или 1.
- Почты `load1…load30@test.local` заранее добавляются в список разрешённых (шаг прогона).

**Критерии прохождения** (проект 11.2)
1. Отправлено фрагментов звука = прирост `audioChunksIn`; `audioBytesDropped` не вырос.
2. `eventLoopDelayP99Ms` ниже 50 в каждом замере.
3. `overheadMs.p95` ниже 50 в последнем замере.
4. `heapUsedMb` в конце не больше чем на 20% выше значения на пятой минуте.
5. На каждое объявление получен непустой ответ без ошибки.

**Проверки**
```ts
it('показатели считают фрагменты, добавку узла и очередь', () => {
  const m = createMetrics(); m.chunkIn(); m.chunkIn(); for (let i = 1; i <= 100; i++) m.overhead(i);
  const r = m.read({ meetings: 3, lanes: 6, outbox: 7 });
  expect(r).toMatchObject({ meetings: 3, lanes: 6, audioChunksIn: 2, outbox: 7, overheadMs: { p50: 50, p95: 95 } });
});
it('повторяющаяся реплика сценария', () => {
  const got: SpeechSignal[] = []; const s = new FakeSpeech([{ lane: 'them', atSec: 1, text: 'раз?', repeatEverySec: 5 }]).open(openArgs((x) => got.push(x)));
  s.write(Buffer.alloc(32000 * 12)); expect(got.filter((x) => x.kind === 'piece')).toHaveLength(3);
});
it('короткий прогон: 3 встречи, 20 секунд, все критерии выполнены', async () => {
  const sys = await startSystem({ script: [{ lane: 'them', atSec: 2, text: 'Что такое индекс?', repeatEverySec: 8 }] });
  expect(await runLoad({ addr: sys.addr, metrics: sys.httpUrl, meetings: 3, seconds: 20, code: '000000' })).toMatchObject({ passed: true, meetings: 3 });
}, 60_000);
```

**Шаги**
- [ ] Написать проверки
- [ ] Убедиться, что падают: модулей нет
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`
- [ ] Полный прогон на локальном стенде с подставными провайдерами и настоящей базой: 30 встреч, 30 минут,
      вопрос каждые 40 секунд. Результат и показатели по минутам — в `docs/reports/load.md`
- [ ] Если критерий не выполнен — найти причину, исправить, повторить прогон; в отчёте оставить оба результата
- [ ] Коммит: `feat: node metrics, load tool and load report`
