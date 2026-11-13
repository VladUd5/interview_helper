# Часть 1. Ядро встречи — план реализации

**Цель:** сервер, на котором пропатченный клиент GhostGPT 0.0.82 проводит встречу из РФ без VPN:
вход по коду, расшифровка двух дорожек, автоответ, ручные запросы, скриншоты — с замером каждого шага.

**Устройство:** два сервиса на TypeScript. Узел встречи держит живую встречу в памяти: движок с командами
и событиями, поверх него — вход, совместимый с gRPC-протоколом GhostGPT. Ядро кабинета хранит всё
в PostgreSQL и доступно только узлу через внутренний HTTP API. Провайдеры речи и текста — за интерфейсами,
у каждого есть подставная реализация.

**Проект, который реализует план:** `docs/part1-meeting-core.md` (далее «проект»; ссылки вида «проект 5.4»).
Рамка — `docs/architecture.md`. Исполнитель читает проект целиком до начала работы.

**Технологии:** Node.js 24, TypeScript (strict, ESM), npm workspaces, vitest, tsx; `@grpc/grpc-js`,
`@grpc/proto-loader`, `protobufjs`; Fastify, zod; `pg`; `jose`; `nodemailer`; `pino`; `ws`;
`eventsource-parser`; `commander`; `yaml`; Docker Compose, Caddy, PostgreSQL 16 (образ `pgvector/pgvector:pg16`).
Версии библиотек — последние стабильные на момент установки, фиксируются lock-файлом.

## Этапы и задачи

| Файл | Этап | Задачи | Нужны ключи или сервер |
|---|---|---|---|
| `stage-1.md` | Рукопожатие: настоящий клиент входит и открывает встречу на локальном сервере | T1–T6 | нет |
| `stage-2.md` | Минимум ядра: база, вход, каталог, встречи, события, команда администратора | T7–T13 | нет |
| `stage-3.md` | Движок на подставных провайдерах, проверочный клиент | T14–T24 | нет |
| `stage-4.md` | Настоящие провайдеры, отчёт о скорости | T25–T27 | для живой проверки |
| `stage-5.md` | Скорость: ранний старт, гонка, проверка моделью, два ответа, пробные замеры | T28–T32 | для живой проверки |
| `stage-6.md` | Скриншоты | T33 | для живой проверки |
| `stage-7.md` | Надёжность и нагрузка | T34–T36 | нет |
| `stage-8.md` | Развёртывание и приёмка | T37–T39 | сервер, домен, ключи, Windows |

Задачи идут по порядку номеров; каждая опирается только на предыдущие.

## Как устроена задача

В каждой задаче: файлы, интерфейсы (что берёт у прежних задач и что отдаёт следующим), проверки с точными
значениями, шаги. Шаги везде одни и те же:

1. Написать проверки из задачи.
2. Запустить их и убедиться, что они падают по названной причине.
3. Реализовать.
4. Убедиться: проверки задачи проходят, `npm test` целиком зелёный, `npm run typecheck` без ошибок.
5. Коммит с сообщением из задачи.

Проверки в задачах — обязательный минимум; исполнитель добавляет свои, если видит непокрытую ветку.

## Общие требования

Действуют в каждой задаче.

- Node.js 24 (`.nvmrc`), TypeScript `strict`, модули ESM.
- Звук не пишется на диск ни в каком режиме.
- Тексты реплик, контекста, запросов и ответов не попадают в журналы на уровне `info` и выше.
  Отладочный вывод текста включается только переменной `DEBUG_TEXT=1`.
- Ключи провайдеров читает только узел; ключ подписи токенов — только ядро.
- Тексты ошибок, уходящих клиенту, не содержат двоеточий. Сервер никогда не возвращает текст «Пользователь не найден».
- Поток ответа всегда закрывается штатно; сообщения для пользователя идут в `content` (проект 5.4).
- Все подбираемые значения лежат в одном объекте настроек (`EngineConfig`, таблица ниже) и меняются
  переменными окружения; в коде движка нет чисел-порогов.
- Бандл клиента GhostGPT в репозиторий не копируется. Проверки, которым он нужен, берут его по пути из
  переменной `GHOSTGPT_MAIN_JS` (по умолчанию `../ghostgpt/reference/0.0.82/main.pretty.js`) и пропускаются
  с понятным сообщением, если файла нет.
- Коммиты — обычные `git commit -m "<сообщение>"` без дополнительных подписей; автор — из глобальных настроек git.
- Узел не обращается к базе; ядро не обращается к провайдерам.

## На что смотреть при проверке кода

Пять случаев, которые проект подразумевает, но прямо не описывает. У каждого есть проверка в задаче-владельце.

1. **Второй запрос клиента приходит, когда ответ уже закончился.** Короткий ответ быстрой модели успевает
   завершиться до второго из двух запросов (проект 4, пункт 2). Ожидается: второй запрос получает тот же
   текст целиком, новая генерация не запускается. Проверка — T19, T20.
2. **Текст второго запроса отличается от реплики пробелами или регистром.** Ожидается: подключение к тому же
   ходу. Проверка — T20.
3. **Модель вернула пустой ответ** (поток закрылся без единого фрагмента). Ожидается: это сбой до первых
   слов, работает запасная. Проверка — T18.
4. **Почта с заглавными буквами или пробелами** при входе. Ожидается: `" User@Mail.RU "` и `user@mail.ru` —
   один пользователь. Проверка — T8.
5. **Фрагмент звука нечётной длины, пустой или очень большой.** Ожидается: пустой игнорируется, нечётный
   байт переносится в следующий фрагмент, фрагмент больше 1 МБ отклоняется, встреча при этом не падает.
   Проверка — T15, T23.

## Карта файлов

```
package.json, tsconfig.base.json, vitest.config.ts, .nvmrc, .gitignore, .env.example
proto/interview.proto                 восстановленное подмножество протокола (31 метод)
config/catalog.yaml                   каталог моделей (боевой)        config/catalog.dev.yaml  (подставной)
config/quick-actions.yaml             быстрые действия по умолчанию
packages/shared/src/
  types.ts        Lane, Verdict, Snapshot, модели, отметки времени
  events.ts       MeetingEvent и схемы zod
  core-api.ts     интерфейс CoreApi, CoreError, схемы запросов внутреннего API
  ids.ts          newId()
  tokens.ts       подпись и проверка токенов
  testkit/core-contract.ts   общий набор проверок любой реализации CoreApi
apps/core/src/
  config.ts  db.ts  migrate.ts  migrations/001_init.sql
  auth/codes.ts  auth/tokens.ts  auth/mailer.ts
  catalog.ts  settings.ts  contexts.ts  snapshot.ts
  meetings.ts  events.ts  latency.ts  files.ts
  http.ts         внутренний API (Fastify)
  jobs.ts         фоновые задачи
  cli.ts          команда администратора
  main.ts
apps/node/src/
  config.ts       EngineConfig и переменные окружения
  metrics.ts      показатели узла               scripts/check-catalog.ts   сверка каталога с агрегатором
  core/http-core.ts  core/memory-core.ts      две реализации CoreApi
  engine/deps.ts        зависимости движка, приёмник событий
  providers/speech.ts  speech-fake.ts  speech-deepgram.ts
  providers/text.ts    text-fake.ts    text-openai.ts   registry.ts
  engine/lane.ts        дорожка: сборка реплик, таблица времени звука, переподключение
  engine/detector.ts    правила поиска вопроса        engine/classifier.ts
  engine/prompt.ts      сборка запроса к модели        engine/messages.ts
  engine/generation.ts  запуск модели, запасные, гонка, два ответа
  engine/turn.ts        ход ответа
  engine/meeting.ts     встреча: дорожки, лента, ходы
  engine/engine.ts      MeetingEngine: реестр встреч, команды, лимиты
  engine/outbox.ts      очередь событий для ядра      engine/probes.ts
  compat/proto.ts  errors.ts  auth.ts  server.ts  http.ts
  compat/handlers/auth.ts  user.ts  session.ts  audio.ts  answer.ts  stubs.ts
  main.ts
apps/node/prompts/      base.md auto.md manual.md screenshot.md short.md classifier.md
apps/node/test/fixtures/questions.jsonl   размеченный набор реплик
tools/bundle/loader.mjs       загрузчик модулей из бандла клиента
tools/bundle/gen-proto.mjs    генератор proto/interview.proto
tools/testclient/src/         проверочный клиент на коде из бандла
tools/load/src/               прогон под нагрузкой
deploy/                       compose.dev.yml compose.yml Caddyfile Dockerfile.node Dockerfile.core backup.sh
docs/ops.md                   памятка по развёртыванию и установке клиента
../ghostgpt/patch/features/80-own-server.cjs   патч клиента (другой проект)
```

## Общие типы

Их используют все задачи. Имена и поля менять нельзя без правки этого раздела.

```ts
// packages/shared/src/types.ts
export type Lane = 'me' | 'them';                    // микрофон | собеседник
export type Verdict = 'question' | 'not_question' | 'unsure';
export type Reasoning = 'off' | 'low' | 'medium' | 'high';
export type RequestKind = 'auto' | 'ask' | 'text' | 'screenshot';
export type AnswerOutcome = 'done' | 'cut' | 'cancelled' | 'superseded' | 'failed';

export interface TextModel { key: string; provider: string; model: string; reasoning: Reasoning; firstTokenDeadlineMs: number }
export interface TextChoice { primary: TextModel; fallbacks: [TextModel, TextModel] }
export interface SpeechModel { key: string; provider: string; model: string }

export interface Snapshot {
  meetingId: string; userId: string;
  language: string;                                  // 'ru' | 'en'
  context: { text: string; terms: string[] };
  models: { speech: SpeechModel; text: TextChoice; vision: TextChoice; fast: TextModel };
  settings: { dualAnswer: boolean };
}

/** Отметки времени ответа, миллисекунды эпохи по часам узла (проект 5.9). */
export interface AnswerMarks {
  speechEnd?: number; pause?: number; decision?: number; request?: number;
  modelFirst?: number; confirm?: number; clientFirst?: number; end?: number;
}

export interface UserDto { id: string; email: string; role: 'user' | 'admin'; createdAt: string }
export interface CatalogModelDto {
  key: string; kind: 'speech' | 'text' | 'vision'; provider: string; model: string; title: string;
  reasoning: Reasoning; fallbacks: string[]; firstTokenDeadlineMs: number; enabled: boolean;
  medianFirstTokenMs: number | null;
}
```

```ts
// packages/shared/src/events.ts
interface Base { id: string; meetingId: string; at: number }
export type MeetingEvent = Base & (
  | { type: 'utterance'; lane: Lane; text: string; confidence: number; startSec: number; endSec: number; verdict: Verdict | null }
  | { type: 'request'; turnId: string; kind: RequestKind; text: string; fileKeys: string[] }
  | { type: 'answer'; turnId: string; model: string; fallbackIndex: number; text: string;
      outcome: AnswerOutcome; marks: AnswerMarks; usage: { in: number; out: number } | null }
  | { type: 'service'; kind: 'meeting_open' | 'meeting_close' | 'alive' | 'auto_answer' | 'lane_reconnect'
        | 'provider_error' | 'prep_cancelled'; data: Record<string, string | number | boolean> }
);
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type MeetingEventInput = DistributiveOmit<MeetingEvent, 'id' | 'at'>;   // id и at добавляет очередь узла
export const meetingEventSchema: z.ZodType<MeetingEvent>;
```

```ts
// packages/shared/src/core-api.ts
export type CoreErrorCode = 'not_allowed' | 'code_already_sent' | 'invalid_code' | 'access_denied'
  | 'not_resumable' | 'not_found' | 'invalid' | 'unavailable';   // invalid — недопустимое значение, причина в message
export class CoreError extends Error { constructor(public code: CoreErrorCode, message?: string) }

export interface CoreApi {
  startLogin(email: string): Promise<void>;                                  // not_allowed | code_already_sent
  confirmLogin(email: string, code: string): Promise<{ token: string; user: UserDto }>;   // invalid_code | not_allowed
  jwks(): Promise<{ keys: object[] }>;
  getLanguage(userId: string): Promise<string>;
  setLanguage(userId: string, language: string): Promise<void>;
  getContext(userId: string): Promise<{ text: string; terms: string[] }>;
  setContextText(userId: string, text: string): Promise<void>;
  clearContext(userId: string): Promise<void>;
  openMeeting(a: { userId: string; title: string }): Promise<Snapshot>;      // access_denied
  resumeMeeting(meetingId: string): Promise<{ snapshot: Snapshot; events: MeetingEvent[] }>;  // not_resumable
  closeMeeting(meetingId: string, reason: 'user' | 'node'): Promise<void>;
  pushEvents(events: MeetingEvent[]): Promise<void>;
  pushLatency(samples: { model: string; firstTokenMs: number; at: number }[]): Promise<void>;
  saveFile(a: { meetingId: string; mime: string; data: Buffer }): Promise<{ key: string }>;
  catalog(): Promise<CatalogModelDto[]>;
}
```

Любой сетевой сбой обращения к ядру — `CoreError('unavailable')`.
Пробные замеры моделей идут отдельным вызовом `pushLatency`, а не событием встречи: они не привязаны к встрече.

## Настройки движка

`EngineConfig` (`apps/node/src/config.ts`). Значения — стартовые из проекта.

| Поле | Значение | Переменная | Откуда |
|---|---|---|---|
| `pauseMs` | 200 | `PAUSE_MS` | 5.2 |
| `utteranceEndMs` | 1000 | `UTTERANCE_END_MS` | 5.2 |
| `watchdogMs` | 2000 | `WATCHDOG_MS` | 5.2, сторож |
| `confirmTimerMs` | 1000 | `CONFIRM_TIMER_MS` | 5.4, подтверждение |
| `announceTtlMs` | 5000 | `ANNOUNCE_TTL_MS` | 5.4, пункт 6 |
| `readerGraceMs` | 1000 | `READER_GRACE_MS` | 5.4, пункт 5 |
| `earlyStart` | false до T28, затем true | `EARLY_START` | 5.4 |
| `classifierEnabled` | true | `CLASSIFIER` | 5.3 |
| `classifierTimeoutMs` | 400 | `CLASSIFIER_TIMEOUT_MS` | 5.3 |
| `raceOnDeadline` | false до T29, затем true | `RACE_ON_DEADLINE` | 5.6 |
| `transcriptChars` | 6000 | `TRANSCRIPT_CHARS` | 5.5 |
| `qaPairs` | 2 | `QA_PAIRS` | 5.5 |
| `qaAnswerChars` | 600 | `QA_ANSWER_CHARS` | 5.5, «в сокращённом виде» |
| `shortMaxTokens` | 120 | `SHORT_MAX_TOKENS` | 5.7 |
| `audioBufferMs` | 5000 | `AUDIO_BUFFER_MS` | 5.2 |
| `maxChunkBytes` | 1 048 576 | — | «На что смотреть», пункт 5 |
| `maxImageBytes` | 10 485 760 | — | 5.8 |
| `maxImages` | 5 | — | 5.8 |
| `maxMeetings` | 40 | `MAX_MEETINGS` | 5.12 |
| `asksPerMinute` | 30 | `ASKS_PER_MINUTE` | 5.12 |
| `maxMeetingMs` | 14 400 000 | `MAX_MEETING_MS` | 5.11 |
| `noStreamCloseMs` | 600 000 | `NO_STREAM_CLOSE_MS` | 5.11 |
| `aliveMs` | 60 000 | — | 5.10 |
| `outboxFlushMs` | 1000 | — | 5.10 |
| `outboxBatch` | 50 | — | 5.10 |
| `outboxMax` | 10 000 | `OUTBOX_MAX` | 5.10 |
| `probeIntervalMs` | 1 800 000 | `PROBE_INTERVAL_MS` | 6 |
| `showTracker` | true | `SHOW_TRACKER` | 13 |

Значения ядра (`apps/core/src/config.ts`): код из 6 цифр, срок 10 минут, 5 попыток, не чаще одного письма
в минуту; токен 30 дней; закрытие «по молчанию» через 2 часа; медиана скорости за 24 часа.

## Порты и переменные

| Сервис | Порт | Главные переменные |
|---|---|---|
| узел, gRPC | 50051 | `GRPC_PORT`, `CORE_URL`, `NODE_SECRET`, `SPEECH_PROVIDER` (`fake` или `deepgram`), `DEEPGRAM_API_KEY`, `PROVIDER_<ИМЯ>_URL`, `PROVIDER_<ИМЯ>_KEY`, `FAKE_SPEECH_SCRIPT`, `PROMPTS_DIR`, `QUICK_ACTIONS_FILE`, `LOG_LEVEL`, `DEBUG_TEXT` |
| узел, HTTP | 8080 | `HTTP_PORT` |
| ядро | 8090 | `PORT`, `DATABASE_URL`, `NODE_SECRET`, `JWT_PRIVATE_KEY`, `SMTP_URL`, `MAIL_FROM`, `FILES_DIR`, `DEV_FIXED_CODE` |
| база для разработки | 54329 | — |

`DEV_FIXED_CODE` действует только при `NODE_ENV` не равном `production`: все коды входа равны этому значению.

## Что нужно от заказчика

| Что | К какой задаче |
|---|---|
| согласие на установку Node.js 24 в домашний каталог (nvm, без sudo) | T1 |
| запуск пропатченного клиента и вход по коду на своей машине | T6 |
| ключ Deepgram, ключ агрегатора моделей | живые проверки T25, T26 и далее |
| машина в Европе, домен, SMTP для писем | T37–T39 |
| записи 20 вопросов (русский и английский), WAV 16 кГц моно | T39 |
| машина с Windows для проверки клиента | T39 |
