# sobes.tech — функционал и архитектура

Разбор сервиса-ориентира. Снято 13.11.2026 под обычным аккаунтом без подписки.

**Источники:** кабинет `sobes.tech/dashboard`, веб-версия встречи, страница загрузок с историей изменений,
публичное описание REST API (`backend.sobes.tech/api/v1/openapi.json`), адреса и строки в клиентском коде страницы,
распакованное настольное приложение 3.6.6 для Linux (раздел 6; приложение не запускалось, разбор по коду).
Серверный код недоступен, поэтому всё, что касается внутренностей сервера, — вывод по косвенным признакам;
такие места помечены словом «вывод».

## 1. Коротко

- Настольное приложение Sobes Copilot (macOS, Windows, экспериментально Linux) и веб-версия встречи с урезанными возможностями.
- Звук расшифровывается **напрямую у провайдера распознавания** (Deepgram или Soniox). Сервер sobes в аудиопотоке не участвует:
  он только выдаёт короткоживущий токен. Для РФ есть три прозрачных ретранслятора (Казахстан, Финляндия, Амстердам).
- Текстовые модели — около 30 штук от 9 разработчиков, **все через одного агрегатора (OpenRouter)**. У каждой модели
  заданы две запасные и измеренное время ответа.
- Сервер: один REST-бэкенд + Centrifugo для событий в реальном времени.

## 2. Функционал

### 2.1 Встреча (приложение и веб)

| Возможность | Как работает |
|---|---|
| Запись | Микрофон и системный звук, два источника: «Вы» и «Собеседник». В вебе — кнопка «Начать запись». |
| Модель расшифровки | Deepgram Nova 3 или Soniox STT v6. Язык расшифровки — один или несколько галочками, без выбора определяется сам. |
| Регион Realtime STT | «Через прокси (если вы в РФ)»: Казахстан, Финляндия, Амстердам. «Напрямую (если вы не в РФ)». Выбирает пользователь. |
| Модель ответа | Окно выбора: поиск, вкладки по разработчикам, у каждой модели время ответа. Есть `Auto`. |
| Уровень рассуждений | Выкл. / Низкий / Средний / Высокий; для каждого показано своё время. У части моделей есть минимальный уровень. |
| Скриншоты | «Качество» — модель видит картинку. «Скорость» — в модель уходит только распознанный текст, ответ до 50% быстрее. |
| Автоответ | Ответ запускается сам по вопросу собеседника. Отдельная инструкция для автоответа в контексте. |
| Ручной запрос | Сообщение, скриншот, вложение, быстрое действие. По умолчанию ждёт окончания расшифровки последней реплики (отключается). |
| Быстрые действия | Наборы (до 12), в наборе до 10 действий: название, текст сообщения, скриншот, «использовать заметки», «отправлять отрезок записи». |
| Несколько чатов | Внутри встречи несколько чатов (subchat); расшифровка идёт в активный. |
| Отмена | Новое сообщение молча отменяет текущую генерацию (настраивается). |
| Отказ модели | Если модель отказалась отвечать, ответ заново пишет модель другого разработчика, в чате пометка. |
| Подсветка | В ответе цветом выделяются ключевая мысль, термины, примеры, спорные места. |
| Перевод | Перевод ответа и перевод расшифровки, язык ответа. |
| Прочее | Режим System Design (схемы), заметки рядом, плавающий чат, экспорт истории. |

Только в приложении: стелс-режим (окно не видно при демонстрации экрана), версия с маскировкой, защита курсора,
скриншот области, горячие клавиши, проверка звука перед встречей, плагины и SDK (TypeScript + React).

### 2.2 Кабинет

| Раздел | Содержание |
|---|---|
| Обзор | Счётчики (встречи, ответы, активные дни, серии), календарь активности, популярные модели. |
| Встречи | Список; у встречи вкладки «Сводка», «История» (расшифровка + запросы + ответы), «Галерея» (скриншоты), экспорт, «Продолжить». |
| Итог собеседования | Генерируется по кнопке. Вкладки «Итог», «Вопросы», «Детали». См. раздел 5. |
| Анализ собеседований | Загрузка готовой записи, расшифровка с разделением говорящих, тот же разбор. |
| Прогресс | Оценки от встречи к встрече, сильные / средние / слабые темы, повторяющиеся пробелы, фильтр по типу интервью. |
| Контексты | Несколько контекстов, один активный. Поля — раздел 5. Проверка контекста тестовым вопросом. Можно поделиться ссылкой. |
| Заметки | Заметки, по которым ассистент ищет при ответе (RAG). Шаблоны, папки. Каталог документации технологий (до 20 подборок). |
| Трекер | Канбан / список / календарь этапов по вакансиям, статистика, офферы, напоминания в Telegram, подписка на календарь. |
| Интеграции | API и MCP (личный токен), Telegram, свой OpenAI-совместимый провайдер, Notion. |
| Подготовка | Мок-собеседования (HR, по резюме, техничка, систем-дизайн, кейс, финал), тренажёры кода и SQL, банк вопросов. |
| Прочее | Вакансии (агрегатор, ~74 тыс.), компании, менторы (доступ ментора к встречам учеников), резюме. |
| Подписка | 7 / 14 / 30 / 90 / 365 дней (30 дней — 2 490 ₽), Т-Банк, ЮKassa, CloudPayments, Robokassa, промокоды, рефералы. |

Автооткликов на вакансии у sobes.tech не найдено. В приложении есть привязка аккаунтов hh.ru и getmatch
(`/api/headhunter/accounts`, `/api/getmatch/accounts`), но используется она как источник резюме.

## 3. Архитектура

### 3.1 Узлы

| Адрес | Роль |
|---|---|
| `sobes.tech` | Сайт и кабинет (Next.js). |
| `backend.sobes.tech` | REST API (`/api/...`), публичный API по токену (`/api/v1`), MCP-сервер (`/mcp`). |
| `ws.sobes.tech/connection/websocket` | Centrifugo: события в реальном времени. Токен подключения — `GET /api/auth/centrifugo`. |
| `dg.`, `dg3.`, `dg4.sobes.tech` | Ретрансляторы к Deepgram (`/v1/listen`). |
| `sx.`, `sx3.`, `sx4.sobes.tech` | Ретрансляторы к Soniox (`/transcribe-websocket`). |
| `docs.sobes.tech`, `status.sobes.tech` | Документация и страница состояния. |

Вход — библиотека better-auth (`/api/auth/get-session`), сессия в cookie; приложение ходит с токеном в заголовке.
Клиент обращается к API через типизированный клиент Eden Treaty, то есть бэкенд написан на Elysia (TypeScript, Bun) (вывод).

### 3.2 Поток звука

```
клиент ──(1) GET /api/meeting/realtime-stt/token?provider=… ──► backend   (короткий токен провайдера)
клиент ══(2) WebSocket со звуком ══► dg*.sobes.tech / sx*.sobes.tech ══► Deepgram / Soniox
                                     или напрямую api.deepgram.com / stt-rt.soniox.com
клиент ◄══ частичные и готовые реплики ══
клиент ──(3) готовые реплики ──► backend (/api/meeting/messages, /api/meeting/voices/…)
```

- Ретранслятор повторяет путь провайдера один в один, то есть это прозрачный прокси WebSocket без своей логики (вывод).
- Задержка расшифровки не зависит от нагрузки на бэкенд: звук через него не идёт.
- В клиентском коде есть параметры Deepgram `nova-3`, `keyterm`, `endpointing`, `interim_results`, событие `UtteranceEnd`.
  Термины из контекста уходят в распознавание как ключевые слова.
- Захват в вебе: `getDisplayMedia` + `AudioWorklet`.

### 3.3 Поток ответа

```
клиент ──► backend: сообщение / скриншот / быстрое действие / автоответ
backend ──► агрегатор моделей ──► модель (при сбое или отказе — запасная)
backend ──► клиент: ответ по частям
```

- Запрос на ответ возвращается сразу, а сам ответ приходит частями через Centrifugo (подробно — раздел 6.2).
- Скриншоты загружаются отдельно (`/api/meeting/images`).
- Состояние настольного приложения по встрече: `/api/meeting/{id}/desktop-status` (веб и приложение видят одну встречу).

### 3.4 Каталог моделей

`GET /api/providers` отдаёт клиенту:

- `providers[]` — группа (разработчик) и её модели. У группы «sobes.tech» поле `realname: "openrouter"`.
- у модели: `name`, `displayName`, `vision`, `features` (метки вроде `FAST`, `CODE_HARD`, `REASONING`, `BASIC`),
  `reasoning {enabled, effort}`, `minReasoningEffort`, `fallbacks` (две запасные в формате `разработчик/модель`),
  `latency` и `latencyByEffort` (измеренные миллисекунды), `meetingCap` (назначение не выяснено).
- `transcriptionLatencies` — замеры для 12 движков распознавания (в интерфейсе веб-встречи доступны два).

Формат запасных моделей и параметра рассуждений совпадает с форматом OpenRouter, поэтому весь каталог,
скорее всего, обслуживается одним ключом агрегатора (вывод).

| Название | Модель | Время, мс | Запасные |
|---|---|---|---|
| Auto | `auto` | 1990 | — |
| GPT Instant | `gpt-oss-120b` | 898 | gpt-6-luna, gemini-3.8-flash |
| GPT Fast | `gpt-6-luna` | 1466 | claude-haiku-5.5, gemini-3.8-flash |
| GPT Smart | `gpt-6.1-terra` | 1780 | claude-sonnet-5.5, gemini-3.8-flash |
| GPT Analytical | `gpt-6.1-sol` | 2162 | claude-sonnet-5.5, gemini-3.8-flash |
| Claude Fast | `claude-haiku-5.5` | 1331 | gpt-6-luna, gemini-3.8-flash |
| Claude Smart | `claude-sonnet-5.5` | 1859 | gpt-6.1-sol, gemini-3.8-flash |
| Claude Analytical | `claude-opus-5.5` | 3793 | gpt-6.1-sol, claude-sonnet-5.5 |
| Gemini Fast | `gemini-3.8-flash` | 3907 | gpt-6.1-sol, claude-sonnet-5.5 |
| Gemini Smart | `gemini-4-hydrogen` | 2384 | gemini-3.8-flash, gpt-6-luna |
| Gemini Analytical | `gemini-4-argon` | 6695 | gpt-6.1-sol, claude-opus-5.5 |
| Grok Fast | `grok-4.3` | 1377 | gpt-6-luna, claude-haiku-5.5 |
| Grok Smart | `grok-4.6` | 2430 | claude-sonnet-5.5, gpt-6.1-terra |
| Grok Analytical | `grok-4.7` | 23613 | claude-sonnet-5.5, gpt-6.1-terra |
| Qwen Instant | `qwen-2.5-72b-instruct` | 3054 | gpt-6-luna, claude-haiku-5.5 |
| Qwen Fast | `qwen3.6-flash` | 30179 | gpt-6-luna, claude-haiku-5.5 |
| Qwen Smart | `qwen3.7-plus` | 2749 | gpt-6.1-terra, claude-sonnet-5.5 |
| Qwen Analytical | `qwen3.8-max` | 126936 | gpt-6.1-sol, claude-opus-5.5 |
| GLM Fast | `glm-5.3-flash` | 1291 | gemini-3.8-flash, gpt-6-luna |
| GLM Smart | `glm-5.3` | 1217 | gpt-6.1-terra, claude-sonnet-5.5 |
| GLM Smart Fast | `glm-5.3-prime` | нет замера | glm-5.3, gpt-6.1-terra |
| Kimi Fast | `kimi-k2.7-code` | 8052 | gpt-6-luna, claude-haiku-5.5 |
| Kimi Smart | `kimi-k3` | 1266 | claude-sonnet-5.5, gpt-6.1-terra |
| Kimi Analytical | `kimi-k3.1-pro` | 2490 | claude-sonnet-5.5, gpt-6.1-terra |
| Poolside Instant | `laguna-xs-2.1` | 2960 | gpt-6-luna, claude-haiku-5.5 |
| DeepSeek Fast | `deepseek-v4-flash-0731` | 1223 | gpt-6-luna, gemini-3.8-flash |
| DeepSeek Smart | `deepseek-v4-pro` | 1769 | gpt-6.1-terra, claude-sonnet-5.5 |

Время — замер сервиса на момент просмотра; оно плавает (у Qwen Fast в окне выбора было 1,9 с, в API — 30 с).

Замеры распознавания, мс: inworld 388, mai-transcribe-2 956, deepgram 1000, voxtral-mini-transcribe 1081,
fish-transcribe-1 1097, grok-stt-1.0 1187, groq-whisper-large-turbo 1269, parakeet 1282, gpt-transcribe 1359,
gpt-4o-mini-transcribe 1474, nemotron-3.5-asr 2136, soniox 3035.

### 3.5 Как решена работа из РФ

1. **Распознавание:** ретрансляторы WebSocket в трёх странах на собственных поддоменах; выбор региона вручную.
2. **Текстовые модели:** к ним ходит только сервер, клиенту зарубежные адреса не нужны.
3. **Сайт и API:** домены сервиса открываются из РФ напрямую.

## 4. Публичный API (`/api/v1`, личный токен)

| Группа | Методы |
|---|---|
| Трекер | доска, колонки, карточки (создание, перенос, архив, история, импорт), настройки, статистика, PDF |
| Встречи | список, встреча, итог (`/summary`), расшифровка (`/transcript`, постранично), прогресс |
| Заметки | список, папки, создание, чтение, правка |
| Контексты | список, чтение |
| Моки, резюме | чтение |
| Ментор | ученики, их встречи, расшифровки, моки |

Тот же набор доступен как MCP-сервер `backend.sobes.tech/mcp` для Claude Code, Codex, Cursor.

## 5. Структуры данных (из описания API)

**Встреча:** `id`, `title`, `createdAt`, `mode`, `source`, `trackerCardId`, `vacancyUrl/Title/Company/Description`,
`hasSummary`, `summaryStatus`, `recordingImport {status, progress, durationMs, …}`, `subchats[] {id, title, createdAt}`.

**Запись расшифровки:** `id`, `subchatId`, `createdAt`, `kind` (4 вида), `source` (4 источника), `text`, `textOffset`,
`textComplete`, `transcribing`, `imageCount`, `recording {sequence, startMs, endMs, speaker {id, label, role}}`.
Расшифровка, запросы пользователя и ответы ассистента лежат в одной ленте сообщений.

**Итог встречи:** `overallSummary`, `interviewType`, `strengths[]`, `weaknesses[]`, `recommendations[]`,
`competencies[] {name, proficiency}`, `topicsDiscussed[]`,
`overallScore {averageCorrectness, averageCompleteness, averageClarity, totalQuestions, answeredQuestions, successRate}`,
`sessions[] {title, questions[]}`. Статус генерации — отдельное поле.

**Прогресс:** по встречам `successRate`, `averageScore`, `answeredQuestions`; по темам — уровень в каждой встрече;
сводка «сильные / средние / слабые».

**Контекст:** `title`, `scenario`, `role`, `responseLanguage[]`, `active`, `technologies[]` + `useTechnologies`,
`cvContext` (текст резюме), `customData`, `customContext` + `useCustomContext`, `answerFormat`, `answerCustom`,
`answerFormatLength`, `useFirstPerson`, `speakingPace`, `fillerTolerance`, `expertiseLevel`, `autoAnswerPrompt`,
`transcriptionTerms[]`, `transcriptionContext`; для учебных сценариев — `examFormat`, `academicLevel`, `rigor`, `curriculum`.

## 6. Настольное приложение 3.6.6 (разбор AppImage)

### 6.1 Из чего собрано

- **Tauri 2** (Rust + системный WebKitGTK), не Electron. Интерфейс — React, зашит в бинарник (633 файла, сжатие brotli).
- Файл и процесс называются `identityproxy`: это сборка с маскировкой. Внутри 20+ значков чужих программ для подмены.
- Нативная часть (по именам библиотек и модулей): захват звука `cpal` / ALSA / PulseAudio / PipeWire, передискретизация `rubato`,
  кодирование FLAC, **Silero VAD** на ONNX Runtime (`silero_vad.onnx`), встроенный `ffmpeg`, WebSocket-клиент, SOCKS-прокси,
  глобальные горячие клавиши, песочница QuickJS для плагинов, Sentry, автообновление с подписью.
- Модули Rust: `realtime_proxy`, `sound_check`, `speech_output`, `branding_linux`, `original_app`, `window_drag`, `device_identity`.

### 6.2 Как приходит ответ модели

1. Клиент шлёт `POST /api/meeting/messages` (multipart): `meetingId`, `subchatId`, `clientTurnId`, `model`, `effort`, `mode`,
   `message`, `metadataJson`, `online`, `rag`, `highlights`, `waitForTranscripts`, `imageRepresentation`, `images[]`.
   Сервер сразу возвращает JSON с созданным сообщением. Тайм-аут загрузки 45 с.
2. Ответ приходит через Centrifugo: канал `meeting-v2:{meetingId}#{accountId}`, формат protobuf.

| Событие | Содержимое |
|---|---|
| `create_meeting_message` | сообщение целиком: `id`, `meetingId`, `text`, `imageUrls`, `model`, `from`, `type`, `reasoning`, `sourcesJson`, `metadataJson`, `createdAt` |
| `update_meeting_message` | приращение: `id`, `textDelta`, `reasoningDelta`, `sequence`, `reset` |
| `done_meeting_message` | генерация завершена |
| `delete_meeting_message` | удаление |
| `create_subchat`, `delete_subchat` | чаты внутри встречи |
| `trigger_quick_action`, `activate_quick_action_set` | команды клиенту |
| `graph_update` | схема для режима System Design |

- `sequence` защищает от повторов и перестановок, `reset` начинает текст заново (подмена модели при отказе).
- Отмена: `POST /api/meeting/messages/{id}/cancel` и `/api/meeting/messages/turns/{clientTurnId}/cancel`.
- Раз в 10 с клиент проверяет соединение и подписку и восстанавливает их.

### 6.3 Распознавание в реальном времени

- Два соединения на встречу: микрофон и системный звук. Провайдеры: Deepgram, Soniox, Inworld.
- Токен: `GET /api/meeting/realtime-stt/token?provider=…`, живёт около 30 с, кэшируется и запрашивается заранее.
- **Deepgram:** `model=nova-3`, `language=multi|en`, `linear16`, 16 кГц, моно, `smart_format`, `punctuate`, `interim_results`,
  `endpointing=200`, `vad_events`, `utterance_end_ms=1000`, `language_hint`, `keyterm` (термины из контекста).
- **Soniox:** `stt-rt-v6`, `pcm_s16le`, 16 кГц, `enable_endpoint_detection`, `language_hints`, `context {text, terms}`.
- Конец реплики: у Deepgram — `UtteranceEnd` или финальный результат, у Soniox — метки `<end>` / `<fin>`.
  Есть сторож: если провайдер не прислал финал, клиент принимает промежуточный текст как готовый.
- При сбое провайдера клиент переключается на следующего; когда кончились все — пауза и новая попытка.

### 6.4 Кто находит вопрос и запускает автоответ

**Сервер.** Клиент после каждой готовой реплики шлёт
`POST /api/meeting/realtime-stt/{meetingId}/{subchatId}/transcript` с параметрами
`autoDetect`, `model`, `effort`, `online`, `rag`, `mode`, `highlights`, язык ответа, настройки распознавания
и телом `{text, provider, source, eventId, deliveryAgeMs}`.
Сервер сам решает, вопрос ли это, и если да — начинает ответ указанной моделью; ответ приходит тем же каналом Centrifugo.

- Отправка идёт через очередь с повторами (задержка от 0,5 до 10 с), очередь переживает перезагрузку окна.
  `eventId` защищает от дублей, `deliveryAgeMs` сообщает серверу, насколько реплика устарела.
- Режим «запись по кнопке»: реплики копятся и уходят одним запросом `…/multi-transcript`
  (`systemText`, `microphoneText`, скриншоты).

### 6.5 Ретрансляторы

- Список маршрутов отдаёт сервер: `GET /api/meeting/realtime-stt/proxies`. Два типа:
  `reverse` — готовый адрес-зеркало провайдера; `http` — HTTP-прокси, через который нативная часть поднимает
  локальный мост `ws://127.0.0.1:…`.
- В приложении маршрут выбирается **автоматически**: нативная часть замеряет задержку всех маршрутов, выбирает лучший,
  запоминает на время и при ошибке переходит к следующему. В веб-версии регион выбирается вручную.
- Пользователь может задать свой HTTP-прокси; тогда через него идёт всё, включая Centrifugo.

### 6.6 Второй режим распознавания — отрезками

Silero VAD на клиенте режет звук на отрезки по паузам; пара отрезков (микрофон + система) уходит на
`POST /api/meeting/voices/{meetingId}/{subchatId}/transcribe` вместе с `transcribeModel`, `model`, `effort`, `rag`.
Расшифровывает уже сервер — отсюда 12 движков в таблице замеров из раздела 3.4.

### 6.7 Прочее в приложении

Оверлей и отдельное окно-суфлёр, защита содержимого окна и курсора, виртуальный курсор, сквозные клики,
запись всего собеседования, проверка звука с тестовым вопросом, поиск по сообщениям, PDF истории и итога,
плагины, индексация кодовой базы в заметки (`/api/notes/codebase`), предпросмотр поиска по заметкам (`/api/notes/rag-preview`).

## 7. Что не выяснено

- Как устроен поиск по заметкам внутри сервера (хранилище, разбиение, модель эмбеддингов).
- Как работает `Auto`: выбор модели на стороне sobes или у агрегатора.
- Как сервер определяет, что реплика — вопрос.
- Промпты для ответов и для разбора встречи.
- Где размещён бэкенд и как он сам достаёт агрегатора.
- Как измеряется время ответа (до первого слова или полное) и как часто.
- Назначение `meetingCap`.
- Работает ли скрытие окна от записи экрана на Linux: приложение не запускалось.
