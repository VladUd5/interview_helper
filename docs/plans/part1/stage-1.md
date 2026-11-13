# Этап 1. Рукопожатие (T1–T6)

Итог этапа: настоящий пропатченный клиент входит по коду и открывает встречу на локальном узле.
Ядра ещё нет — узел работает с его заменой в памяти. Провайдеров нет — звук принимается и отбрасывается.

Общие типы, настройки и правила — в `README.md`. Шаги каждой задачи — стандартные пять из `README.md`.

---

### T1. Каркас репозитория и общие типы

**Файлы**
- Создать: `.gitignore`, `.nvmrc` (`24`), `package.json`, `tsconfig.base.json`, `vitest.config.ts`, `.env.example`
- Создать: `packages/shared/package.json`, `packages/shared/src/{types,events,core-api,ids,tokens}.ts`, `packages/shared/src/index.ts`
- Проверки: `packages/shared/test/{ids,events,tokens}.test.ts`

**Интерфейсы — отдаёт**
- Всё из раздела «Общие типы» `README.md`.
- `newId(): string` — `crypto.randomUUID()`.
- `tokens.ts`:
  ```ts
  export interface AuthUser { userId: string; email: string; role: 'user' | 'admin' }
  export function generateKeyPair(): Promise<{ privatePem: string; jwk: object & { kid: string } }>   // Ed25519
  export function signToken(privatePem: string, kid: string, user: UserDto, ttlSec: number, nowSec?: number): Promise<string>
  export function verifyToken(jwks: { keys: object[] }, token: string, nowSec?: number): Promise<AuthUser>   // бросает при плохой подписи и истёкшем сроке
  ```
  Алгоритм `EdDSA`; поля токена: `sub`, `email`, `role`, `iat`, `exp`; в заголовке `kid`.

**Подготовка (один раз)**
- Установить Node.js 24 через nvm в домашний каталог (системный Node 12 не подходит). Нужно согласие заказчика.
- В каталоге проекта выполнить `git init`: сейчас проект лежит внутри пустого репозитория домашнего каталога.
- `.gitignore`: `node_modules/`, `dist/`, `.env`, `*.AppImage`, `files/`, `tools/.cache/`, `coverage/`.
- `package.json`: `"type": "module"`, `"workspaces": ["packages/*", "apps/*", "tools/*"]`, скрипты
  `test` (`vitest run`), `typecheck` (`tsc -b`), `db:up` (`docker compose -f deploy/compose.dev.yml up -d`).

**Проверки**
```ts
it('newId даёт разные UUID', () => {
  const a = newId(), b = newId();
  expect(a).toMatch(/^[0-9a-f-]{36}$/); expect(a).not.toBe(b);
});
it('схема события принимает реплику и отвергает неизвестный тип', () => {
  const ok = { id: newId(), meetingId: newId(), at: 1, type: 'utterance', lane: 'them',
               text: 'x', confidence: 0.9, startSec: 0, endSec: 1, verdict: 'question' };
  expect(meetingEventSchema.parse(ok)).toEqual(ok);
  expect(() => meetingEventSchema.parse({ ...ok, type: 'nope' })).toThrow();
});
it('токен подписывается и проверяется, истёкший отвергается', async () => {
  const { privatePem, jwk } = await generateKeyPair();
  const user = { id: 'u1', email: 'a@b.c', role: 'user', createdAt: '2026-01-01T00:00:00Z' } as const;
  const t = await signToken(privatePem, jwk.kid, user, 30 * 86400, 1000);
  expect(await verifyToken({ keys: [jwk] }, t, 1001)).toEqual({ userId: 'u1', email: 'a@b.c', role: 'user' });
  await expect(verifyToken({ keys: [jwk] }, t, 1000 + 30 * 86400 + 1)).rejects.toThrow();
  expect(JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString()).exp).toBe(1000 + 30 * 86400);
});
```

**Шаги**
- [x] Подготовка: Node.js 24, `git init`, `.gitignore`; первый коммит существующих `docs/` и `research/` — `docs: architecture, part 1 design and plan`
- [x] Написать проверки
- [x] Убедиться, что падают: модулей ещё нет
- [x] Реализовать
- [x] `npm test`, `npm run typecheck`
- [x] Коммит: `chore: repository skeleton and shared types`

---

### T2. Загрузчик кода клиента и `interview.proto`

Проверено заранее: модуль протокола (номер 88680) и gRPC-библиотека клиента (номер 646) загружаются из
`main.pretty.js` отдельно от приложения; в таблице 1020 модулей, модуль протокола отдаёт 443 имени.

**Файлы**
- Создать: `tools/bundle/package.json`, `tools/bundle/loader.mjs`, `tools/bundle/gen-proto.mjs`
- Создать: `proto/interview.proto`
- Проверки: `tools/bundle/test/proto-compat.test.ts`

**Интерфейсы — отдаёт**
```ts
export const PROTO_MODULE = 88680, GRPC_MODULE = 646;
export function bundleAvailable(): boolean;            // есть ли файл по GHOSTGPT_MAIN_JS
export function loadBundleModule(id: number): any;     // exports модуля webpack
```
- `proto/interview.proto`: `package interview; service InterviewService` с 31 методом из таблицы ниже
  и всеми сообщениями, до которых от них можно дойти.

**Как работает загрузчик** (сигнатура этого не определяет)
- Модуль в файле начинается строкой по образцу `/^      (\d+(?:e\d+)?): ?(?:function|\(|\w+ =>)/` — ровно шесть
  пробелов. Номер бывает в виде `81e3`: ключ приводится через `String(Number(x))`.
- Текст модуля — строки от заголовка до следующего заголовка; убрать префикс `номер:` и хвостовую запятую,
  выполнить через `vm.runInThisContext('(' + текст + ')')`, вызвать с `(module, exports, require)`.
- `require(id)` загружает модуль по номеру, с кэшем; ему нужны помощники webpack `d`, `r`, `o`, `n`.
- Перед загрузкой задать `globalThis.require = createRequire(import.meta.url)`: встроенные модули Node
  в бандле объявлены как `e.exports = require("fs")`.

**Как работает генератор**
Для каждого сообщения читает `Message.encode.toString()` из загруженного модуля:
- `t.uint32(TAG).string(e.field)` — скаляр; номер поля — `TAG >> 3`, тип — по имени метода записи;
- `X.encode(e.field, t.uint32(TAG).fork())` — вложенное сообщение `X`; `c.Timestamp` — `google.protobuf.Timestamp`,
  `s.Empty` — `google.protobuf.Empty`;
- `for (const n of e.field)` — `repeated`; условие `void 0 !== e.field` — `optional`.

Результат записывается в `proto/interview.proto` и коммитится. Нерегулярные поля можно поправить руками:
судья — проверка совместимости.

**Методы** (запрос → ответ; `⇄` — поток в обе стороны, `⇒` — поток от сервера)

| Метод | Запрос | Ответ |
|---|---|---|
| `StartEmailLogin` | `EmailCodeRequest` | `EmailCodeResponse` |
| `ConfirmEmailLogin` | `ConfirmEmailCodeRequest` | `UserWithToken` |
| `StartEmailRegistration` | `RegistrationRequest` | `EmailCodeResponse` |
| `ConfirmEmailRegistration` | `ConfirmEmailCodeRequest` | `UserWithToken` |
| `GetUserInfo` | `GetUserInfoRequest` | `UserInfo` |
| `GetUserSubscription` | `GetUserSubscriptionRequest` | `GetUserSubscriptionResponse` |
| `CreateSession` | `CreateSessionRequest` | `Session` |
| `CompleteSession` | `CompleteSessionRequest` | `google.protobuf.Empty` |
| `UpdateSessionSettings` | `UpdateSessionSettingsRequest` | `UpdateSessionSettingsResponse` |
| `StreamAudio` ⇄ | `AudioChunk` | `TranscriptionResult` |
| `SendManualMessage` ⇒ | `SendManualMessageRequest` | `AIResponseChat` |
| `SendImage` ⇒ | `SendImageRequest` | `AIResponseChat` |
| `SendImages` ⇒ | `SendImagesRequest` | `AIResponseChat` |
| `ListSessions` | `ListSessionsRequest` | `ListSessionsResponse` |
| `GetLanguages` | `GetLanguagesRequest` | `GetLanguagesResponse` |
| `GetUserLanguage` | `GetUserLanguageRequest` | `GetUserLanguageResponse` |
| `SetUserLanguage` | `SetUserLanguageRequest` | `SetUserLanguageResponse` |
| `GetQuickActions` | `GetQuickActionsRequest` | `GetQuickActionsResponse` |
| `GetUserContext` | `GetUserContextRequest` | `UserContext` |
| `SetUserContext` | `SetUserContextRequest` | `UserContext` |
| `DeleteUserContext` | `DeleteUserContextRequest` | `google.protobuf.Empty` |
| `SetAiCheckboxesEnabled` | `SetAiCheckboxesEnabledRequest` | `SetAiCheckboxesEnabledResponse` |
| `GetTrackerStages` | `GetTrackerStagesRequest` | `GetTrackerStagesResponse` |
| `AnalyzeTrackerProgress` | `AnalyzeTrackerProgressRequest` | `AnalyzeTrackerProgressResponse` |
| `GetSessionProgress` | `GetSessionProgressRequest` | `GetSessionProgressResponse` |
| `MarkTrackerQuestion` | `MarkTrackerQuestionRequest` | `MarkTrackerQuestionResponse` |
| `AnalyzeClientPortrait` | `AnalyzeClientPortraitRequest` | `AnalyzeClientPortraitResponse` |
| `GetClientPortrait` | `GetClientPortraitRequest` | `AnalyzeClientPortraitResponse` |
| `UploadFile` | `FileUploadRequest` | `FileUploadResponse` |
| `ExecuteCode` | `ExecuteCodeRequest` | `ExecuteCodeResponse` |
| `SynthesizeText` ⇒ | `SynthesizeTextRequest` | `SynthesizeTextResponse` |

**Проверки** (пропускаются, если бандла нет)
```ts
const bundle = loadBundleModule(PROTO_MODULE);
const root = protobuf.loadSync('proto/interview.proto');

it('AudioChunk кодируется байт в байт как у клиента', () => {
  const T = root.lookupType('interview.AudioChunk');
  const m = { sessionId: 's1', data: Buffer.from([1, 2, 3]), format: 'pcm', speaker: 'user', ragEnabled: true };
  expect(Buffer.from(T.encode(T.create(m)).finish()).toString('hex'))
    .toBe('0a02733112030102031a0370636d2a04757365723001');
});

it.each(usedMessageNames)('%s читается обеими сторонами', (name) => {
  const T = root.lookupType('interview.' + name);
  const sample = fillAllFields(T);                      // каждое поле — не значение по умолчанию, вглубь
  const fromBundle = bundle[name].encode(bundle[name].fromPartial(sample)).finish();
  const ours = T.encode(T.decode(fromBundle)).finish();
  expect(bundle[name].toJSON(bundle[name].decode(ours))).toEqual(bundle[name].toJSON(bundle[name].fromPartial(sample)));
});

it('в proto ровно 31 метод и пути совпадают с клиентом', () => {
  const svc = root.lookupService('interview.InterviewService');
  expect(Object.keys(svc.methods)).toHaveLength(31);
  for (const m of Object.keys(svc.methods))
    expect(bundle.InterviewServiceService[m[0].toLowerCase() + m.slice(1)].path).toBe('/interview.InterviewService/' + m);
});
```
`usedMessageNames` — все сообщения из `proto/interview.proto`, кроме типов Google.

**Шаги**
- [x] Написать проверки
- [x] Убедиться, что падают: нет `proto/interview.proto`
- [x] Реализовать загрузчик, генератор, сгенерировать и выверить proto
- [x] `npm test`, `npm run typecheck`
- [x] Коммит: `feat: client bundle loader and reconstructed interview.proto`

---

### T3. Сервер gRPC, заглушки и HTTP

**Файлы**
- Создать: `apps/node/package.json`, `apps/node/src/config.ts`, `apps/node/src/main.ts`
- Создать: `apps/node/src/compat/{proto,errors,server,http}.ts`, `apps/node/src/compat/handlers/stubs.ts`
- Создать: `tools/testclient/package.json`, `tools/testclient/src/raw.ts`, `apps/node/test/harness.ts`
- Проверки: `apps/node/test/compat/{stubs,http}.test.ts`

**Интерфейсы — берёт:** `proto/interview.proto`, `loadBundleModule` (T2).

**Интерфейсы — отдаёт**
```ts
// compat/errors.ts
export function grpcError(code: grpc.status, text: string): grpc.ServiceError;
// compat/server.ts
export type Handlers = Partial<Record<string, grpc.UntypedHandleCall>>;       // ключ — имя метода с маленькой буквы
export function createGrpcServer(handlers: Handlers): grpc.Server;
// compat/http.ts
export function createHttpServer(a: { health(): object }): FastifyInstance;
// tools/testclient/src/raw.ts — клиент на коде из бандла, с теми же параметрами, что у настоящего
export function connect(addr: string, opts?: { token?: string }): { client: any; close(): void };
// apps/node/test/harness.ts
export function startNode(overrides?: Partial<NodeDeps>): Promise<{ addr: string; httpUrl: string; deps: NodeDeps; stop(): Promise<void> }>;
```
- Параметры сервера: приём сообщений до 32 МБ (`grpc.max_receive_message_length = 33554432`);
  keepalive клиента каждые 10 с разрешён (`grpc.keepalive_permit_without_calls = 1`,
  `grpc.http2.min_ping_interval_without_data_ms = 5000`, `grpc.http2.max_pings_without_data = 0`).
- `connect` передаёт клиенту `grpc.keepalive_time_ms: 10000`, `grpc.keepalive_timeout_ms: 5000` и добавляет
  заголовок `authorization: Bearer <token>`, если токен задан.
- `proto.ts` загружает описание с параметрами `keepCase: false, longs: Number, defaults: true, oneofs: true`.

**Ответы заглушек**

| Метод | Ответ |
|---|---|
| `ListSessions` | `{ sessions: [], total: 0 }` |
| `SetAiCheckboxesEnabled` | `{ success: true, aiCheckboxesEnabled: false }` |
| `GetTrackerStages` | `{ stages: [] }` |
| `AnalyzeTrackerProgress` | `{ matchedQuestionIds: [] }` |
| `GetSessionProgress` | `{ questions: [] }` |
| `MarkTrackerQuestion` | `{}` |
| `AnalyzeClientPortrait`, `GetClientPortrait` | `{ content: '', sourceMessageCount: 0 }` |
| `ExecuteCode` | `{ status: 'error', error: 'В этой версии недоступно' }` |
| `UploadFile` | ошибка: код 12, текст `В этой версии недоступно` |
| `SynthesizeText` | ошибка: код 12, текст `В этой версии недоступно` |

**Проверки**
```ts
it('заглушки отвечают без ошибок', async () => {
  expect(await call(client, 'getTrackerStages', {})).toEqual({ stages: [] });
  expect(await call(client, 'listSessions', { limit: 10, offset: 0 })).toEqual({ sessions: [], total: 0 });
  expect((await call(client, 'executeCode', {})).error).toBe('В этой версии недоступно');
});
it('UploadFile отказывает кодом 12 без двоеточий в тексте', async () => {
  const e = await call(client, 'uploadFile', { fileName: 'a', fileData: Buffer.alloc(1) }).catch((x) => x);
  expect(e.code).toBe(12); expect(e.details).toBe('В этой версии недоступно');
});
it('необъявленный метод отвечает «не реализовано»', async () => {
  const e = await call(client, 'getSession', { sessionId: 'x' }).catch((x) => x);
  expect(e.code).toBe(12);
});
it('HTTP: формат звука, устройства, живость', async () => {
  expect(await (await fetch(httpUrl + '/api/v1/audio/capabilities')).json()).toEqual({ opus: false });
  expect((await fetch(httpUrl + '/api/v1/devices/save', { method: 'POST', body: '{}' })).status).toBe(200);
  expect((await fetch(httpUrl + '/healthz')).status).toBe(200);
});
it.skipIf(!process.env.SLOW)('соединение переживает 25 с простоя с keepalive клиента', async () => {
  await sleep(25_000);
  expect(await call(client, 'getTrackerStages', {})).toEqual({ stages: [] });
});
```
`call(client, method, request)` — помощник в `harness.ts`: унарный вызов как промис.

**Шаги**
- [x] Написать проверки
- [x] Убедиться, что падают: сервера нет
- [x] Реализовать
- [x] `npm test`, `SLOW=1 npx vitest run apps/node/test/compat/stubs.test.ts`, `npm run typecheck`
- [x] Коммит: `feat(node): grpc server with stub methods and http endpoints`

---

### T4. Замена ядра в памяти, доступ, методы входа и пользователя

**Файлы**
- Создать: `apps/node/src/core/memory-core.ts`, `apps/node/src/compat/auth.ts`
- Создать: `apps/node/src/compat/handlers/{auth,user}.ts`, `config/quick-actions.yaml`
- Изменить: `apps/node/src/compat/errors.ts`, `apps/node/src/main.ts`, `apps/node/test/harness.ts`
- Проверки: `apps/node/test/compat/{auth,user}.test.ts`

**Интерфейсы — берёт:** `CoreApi`, `CoreError`, `signToken`, `verifyToken` (T1); `createGrpcServer` (T3).

**Интерфейсы — отдаёт**
```ts
// core/memory-core.ts — полная реализация CoreApi в памяти, для проверок и локального запуска
export class MemoryCore implements CoreApi {
  allow(email: string): void;
  lastCode(email: string): string | undefined;
  failing: boolean;                       // true — каждый вызов бросает CoreError('unavailable')
  readonly events: MeetingEvent[];        // всё, что пришло через pushEvents
  readonly latency: { model: string; firstTokenMs: number; at: number }[];
  snapshotOverrides: Partial<Snapshot>;   // подмешивается в снимок openMeeting
}
// compat/auth.ts
export function createVerifier(core: CoreApi): { verify(token: string): Promise<AuthUser> };   // ключи кэшируются, перечитываются раз в 10 минут и при неизвестном kid
export function withAuth<Req, Res>(v: Verifier, h: (user: AuthUser, call: any, cb?: any) => void): grpc.UntypedHandleCall;
// compat/errors.ts
export function toGrpcError(err: unknown): grpc.ServiceError;
```
- `MemoryCore` ведёт себя как настоящее ядро (T8–T11): почта приводится к нижнему регистру без пробелов;
  код — 6 цифр; повтор `startLogin` раньше чем через минуту — `code_already_sent`; снимок по умолчанию
  содержит подставные модели (`provider: 'fake'`).
- `main.ts`: при `CORE_URL=memory:` узел стартует с `MemoryCore`; почты из `DEV_ALLOW` (через запятую)
  разрешены, код входа — `DEV_FIXED_CODE`.

**Соответствие ошибок** (`toGrpcError`)

| Ошибка | Код | Текст |
|---|---|---|
| `CoreError('not_allowed')`, `('access_denied')` | 7 | `Доступ закрыт. Почта не в списке разрешённых` |
| `CoreError('code_already_sent')` | 6 | `Код уже отправлен` |
| `CoreError('invalid_code')` | 3 | `Неверный код` |
| `CoreError('unavailable')` | 14 | `Сервер временно недоступен` |
| нет токена, плохая подпись, срок истёк | 16 | `unauthenticated` |
| прочее | 13 | `Внутренняя ошибка` |

**Ответы методов**

| Метод | Ответ |
|---|---|
| `StartEmailLogin`, `StartEmailRegistration` | `core.startLogin(email)` → `{ success: true }` |
| `ConfirmEmailLogin`, `ConfirmEmailRegistration` | `core.confirmLogin` → `{ user: { id, email, firstName: '', lastName: '', isAdmin }, token, showReferralSourceSurvey: false }` |
| `GetUserInfo` | **без обращения к ядру**: `{ user: { id, email, firstName: '', lastName: '', isAdmin }, limit: { usageLimitSeconds: 0, usageSeconds: 0, audioBlocked: false }, showReferralSourceSurvey: false, showTracker: config.showTracker, aiCheckboxesEnabled: false, welcomeMessage: '', clientPortraitEnabled: false }` |
| `GetUserSubscription` | `{ subscriptionInfo: { subscription: { plan: { name: 'Группа' } }, isActive: true, isUnlimited: true } }` |
| `GetLanguages` | `{ languages: [ { id: 'ru', code: 'ru', name: 'Русский', nativeName: 'Русский', isActive: true }, { id: 'en', code: 'en', name: 'English', nativeName: 'English', isActive: true } ] }` |
| `GetUserLanguage` | `{ success: true, language }` по `core.getLanguage` |
| `SetUserLanguage` | неизвестный `languageId` — код 3 `Неизвестный язык`; иначе `core.setLanguage`, `{ success: true, language }` |
| `GetQuickActions` | `{ actions }` из `config/quick-actions.yaml`, по возрастанию `sortOrder`; поля `id`, `label`, `promptText`, `icon`, `sortOrder` |
| `GetUserContext` | `{ text }` по `core.getContext` |
| `SetUserContext` | `core.setContextText`, ответ `{ text }` |
| `DeleteUserContext` | `core.clearContext`, пустой ответ |

Все методы, кроме четырёх методов входа, обёрнуты в `withAuth`; заглушки из T3 — тоже.
`config/quick-actions.yaml` — четыре действия: «Короче», «Подробнее», «Пример кода», «Объясни проще».

**Проверки**
```ts
it('вход по коду выдаёт токен, с которым работает GetUserInfo', async () => {
  core.allow('user@mail.ru');
  expect(await call(anon, 'startEmailLogin', { email: 'user@mail.ru', timezone: '' })).toEqual({ success: true });
  const r = await call(anon, 'confirmEmailLogin', { email: 'user@mail.ru', code: core.lastCode('user@mail.ru'), timezone: '', referralCode: '' });
  expect(r.token).not.toBe(''); expect(r.user.email).toBe('user@mail.ru'); expect(r.showReferralSourceSurvey).toBe(false);
  const info = await call(connect(addr, { token: r.token }).client, 'getUserInfo', {});
  expect(info.user.email).toBe('user@mail.ru'); expect(info.showReferralSourceSurvey).toBe(false); expect(info.showTracker).toBe(true);
});
it('регистрация ведёт себя как вход', async () => {
  core.allow('new@mail.ru');
  expect(await call(anon, 'startEmailRegistration', { email: 'new@mail.ru', firstName: '', lastName: '' })).toEqual({ success: true });
});
it('почта не из списка — код 7; повтор — код 6 «Код уже отправлен»; неверный код — код 3', async () => {
  expect((await call(anon, 'startEmailLogin', { email: 'x@y.z' }).catch((e) => e)).code).toBe(7);
  core.allow('a@b.c'); await call(anon, 'startEmailLogin', { email: 'a@b.c' });
  const again = await call(anon, 'startEmailLogin', { email: 'a@b.c' }).catch((e) => e);
  expect(again.code).toBe(6); expect(again.details).toBe('Код уже отправлен');
  expect((await call(anon, 'confirmEmailLogin', { email: 'a@b.c', code: '000000x' }).catch((e) => e)).code).toBe(3);
});
it('ни один текст ошибки не содержит двоеточия и «Пользователь не найден»', () => {
  for (const code of ['not_allowed', 'code_already_sent', 'invalid_code', 'access_denied', 'unavailable'] as const) {
    const d = toGrpcError(new CoreError(code)).details;
    expect(d).not.toContain(':'); expect(d).not.toContain('Пользователь не найден');
  }
});
it('без токена и с истёкшим токеном — код 16', async () => {
  expect((await call(anon, 'getUserInfo', {}).catch((e) => e)).code).toBe(16);
  expect((await call(connect(addr, { token: expiredToken }).client, 'getTrackerStages', {}).catch((e) => e)).code).toBe(16);
});
it('GetUserInfo отвечает при недоступном ядре', async () => {
  core.failing = true;
  expect((await call(authed, 'getUserInfo', {})).user.email).toBe('user@mail.ru');
});
it('язык, контекст и быстрые действия', async () => {
  expect((await call(authed, 'getLanguages', {})).languages.map((l: any) => l.id)).toEqual(['ru', 'en']);
  await call(authed, 'setUserLanguage', { languageId: 'en' });
  expect((await call(authed, 'getUserLanguage', {})).language.code).toBe('en');
  expect((await call(authed, 'setUserLanguage', { languageId: 'xx' }).catch((e) => e)).code).toBe(3);
  await call(authed, 'setUserContext', { text: 'Go, 5 лет' });
  expect((await call(authed, 'getUserContext', {})).text).toBe('Go, 5 лет');
  await call(authed, 'deleteUserContext', {});
  expect((await call(authed, 'getUserContext', {})).text).toBe('');
  expect((await call(authed, 'getQuickActions', {})).actions.map((a: any) => a.label)).toEqual(['Короче', 'Подробнее', 'Пример кода', 'Объясни проще']);
  expect((await call(authed, 'getUserSubscription', {})).subscriptionInfo.subscription.plan.name).toBe('Группа');
});
```

**Шаги**
- [x] Написать проверки
- [x] Убедиться, что падают: методы не объявлены, ответ — код 12
- [x] Реализовать
- [x] `npm test`, `npm run typecheck`
- [x] Коммит: `feat(node): login, user methods and in-memory core`

---

### T5. Каркас движка, методы встречи и приём звука

**Файлы**
- Создать: `apps/node/src/engine/engine.ts`, `apps/node/src/engine/messages.ts`
- Создать: `apps/node/src/compat/handlers/{session,audio,answer}.ts`
- Изменить: `apps/node/src/main.ts`, `apps/node/test/harness.ts`, `package.json` (скрипт `dev:node`)
- Проверки: `apps/node/test/engine/registry.test.ts`, `apps/node/test/compat/session.test.ts`

**Интерфейсы — берёт:** `CoreApi`, `MemoryCore`, `withAuth`, `toGrpcError`.

**Интерфейсы — отдаёт** (окончательная форма движка; тела наполняются в этапе 3)
```ts
// engine/engine.ts
export type EngineErrorCode = 'session_not_active' | 'limit' | 'access_denied' | 'bad_request' | 'restarting';
export class EngineError extends Error { constructor(public code: EngineErrorCode, message?: string) }

export interface UtteranceOut {
  id: string; meetingId: string; lane: Lane; text: string; confidence: number;
  startSec: number; endSec: number; verdict: Verdict | null; questionConfidence: number; autoTriggered: boolean;
}
export interface ImageIn { mime: 'image/jpeg' | 'image/png'; data: Buffer }
export interface AnswerReader extends AsyncIterable<string> { close(): void }   // close — читатель ушёл
export interface LaneHandle { audio(pcm: Buffer): void; close(): void }

export class MeetingEngine {
  constructor(deps: EngineDeps);
  openMeeting(a: { userId: string; title: string; autoAnswer: boolean; resumeId?: string }): Promise<{ meetingId: string; startedAt: number }>;
  closeActiveMeeting(userId: string): Promise<void>;                       // ошибок не бросает
  setAutoAnswer(a: { meetingId: string; userId: string; on: boolean }): Promise<void>;
  attachLane(a: { meetingId: string; userId: string; lane: Lane;
                  onUtterance(u: UtteranceOut): void; onEnd(err?: EngineError): void }): Promise<LaneHandle>;
  ask(a: { meetingId: string; userId: string; text: string; images: ImageIn[] }): Promise<AnswerReader>;
  activeMeetings(): { meetingId: string; userId: string; startedAt: number }[];
  shutdown(): Promise<void>;
}
export interface EngineDeps { core: CoreApi; config: EngineConfig; log: Logger }   // расширяется в T14, T21
// engine/messages.ts
export type MessageKey = 'cut' | 'exhausted' | 'no_question';
export function msg(language: string, key: MessageKey): string;
```
- `msg`: `cut` — `\n\n— Ответ оборван. Нажмите «Спросить» ещё раз.`; `exhausted` — `Модели сейчас недоступны.
  Попробуйте ещё раз.`; `no_question` — `Собеседник пока ничего не спросил.` Для `en` — английские варианты.
- На этом этапе: `attachLane` отбрасывает звук; `ask` отдаёт `msg(language, 'no_question')` и закрывается.
- Встреча чужого пользователя и неизвестная встреча — `EngineError('session_not_active')`.
- `toGrpcError`: `session_not_active` → код 9, текст всегда ровно `Session is not active`; `limit` → код 8;
  `access_denied` → код 7; `bad_request` → код 3. Для `limit` и `bad_request` текст — `message` ошибки, если он
  задан; по умолчанию у `limit` — `Достигнут предел встреч на сервере (limit)`, у `bad_request` — `Неверный запрос`.
  `restarting` → код 14, `Сервер перезапускается`: клиент переподключится сам.
- `shutdown()` встречи в ядре **не закрывает**: потоки дорожек получают `onEnd(EngineError('restarting'))`,
  читатели ответов закрываются штатно, память освобождается. После перезапуска узла встреча поднимается из ядра (T34).

**Поведение методов**

| Метод | Поведение |
|---|---|
| `CreateSession` | `engine.openMeeting`; ответ `{ id, userId, title, startTime, createdAt, status: 'active', autoDetectionEnabled }` |
| `CompleteSession` | `engine.closeActiveMeeting(user)`; всегда пустой успешный ответ |
| `UpdateSessionSettings` | `engine.setAutoAnswer`; `{ success: true, message: '' }` |
| `StreamAudio` | по первому фрагменту — `attachLane`: `speaker` `user` → `me`; `interviewer` и `system` → `them`; иное — код 3. `format` не `pcm` — код 3. Реплики уходят как `TranscriptionResult` с `speaker` `user` или `system`; `questionDetected = verdict === 'question'`, `autoAiTriggered = autoTriggered`. `isLast` или конец потока — `handle.close()` |
| `SendManualMessage` | `engine.ask` с текстом; каждый фрагмент — `{ sessionId, content }`; в конце штатное закрытие потока; отмена потока клиентом — `reader.close()` |

**Проверки**
```ts
// engine/registry.test.ts
it('новая встреча того же пользователя закрывает прежнюю', async () => {
  const a = await engine.openMeeting({ userId: 'u1', title: 'a', autoAnswer: true });
  const b = await engine.openMeeting({ userId: 'u1', title: 'b', autoAnswer: true });
  expect(engine.activeMeetings().map((m) => m.meetingId)).toEqual([b.meetingId]);
  await expect(engine.ask({ meetingId: a.meetingId, userId: 'u1', text: 'x', images: [] }))
    .rejects.toMatchObject({ code: 'session_not_active' });
});
it('чужая встреча недоступна', async () => {
  const a = await engine.openMeeting({ userId: 'u1', title: 'a', autoAnswer: true });
  await expect(engine.setAutoAnswer({ meetingId: a.meetingId, userId: 'u2', on: false }))
    .rejects.toMatchObject({ code: 'session_not_active' });
});
it('closeActiveMeeting без встречи не бросает', async () => { await engine.closeActiveMeeting('nobody'); });

// compat/session.test.ts
it('CreateSession возвращает активную встречу', async () => {
  const s = await call(authed, 'createSession', { title: 'Собес', autoDetectionEnabled: true, resumeSessionId: '' });
  expect(s.id).toMatch(/^[0-9a-f-]{36}$/); expect(s.status).toBe('active'); expect(s.autoDetectionEnabled).toBe(true);
});
it('звук в неизвестную встречу — код 9 с точным текстом', async () => {
  const e = await firstError(audioStream(authed, { sessionId: newId(), speaker: 'user', format: 'pcm' }));
  expect(e.code).toBe(9); expect(e.details).toBe('Session is not active');
});
it('формат не pcm и неизвестный говорящий — код 3', async () => {
  expect((await firstError(audioStream(authed, { sessionId, speaker: 'user', format: 'opus' }))).code).toBe(3);
  expect((await firstError(audioStream(authed, { sessionId, speaker: 'robot', format: 'pcm' }))).code).toBe(3);
});
it('CompleteSession без встречи отвечает успехом', async () => {
  expect(await call(authed, 'completeSession', {})).toEqual({});
});
it('SendManualMessage отдаёт текст и закрывается без ошибки', async () => {
  expect(await collect(authed.sendManualMessage({ sessionId, text: '', ragEnabled: false })))
    .toEqual({ text: 'Собеседник пока ничего не спросил.', error: null });
});
```
`audioStream`, `firstError`, `collect` — помощники в `harness.ts`.

**Шаги**
- [x] Написать проверки
- [x] Убедиться, что падают: методы не объявлены
- [x] Реализовать
- [x] `npm test`, `npm run typecheck`
- [x] Коммит: `feat(node): meeting registry, session methods and audio intake`

---

### T6. Патч клиента и живая проверка рукопожатия

Работа идёт в соседнем проекте `../ghostgpt`. Правила патчей — `../ghostgpt/ARCHITECTURE.md`, раздел 15:
замены ищутся в минифицированном бандле, каждая должна найтись ровно один раз, иначе сборка падает.

**Файлы**
- Создать: `../ghostgpt/patch/features/80-own-server.cjs`
- Изменить: `../ghostgpt/ARCHITECTURE.md` (строка в таблице фич, раздел 15)
- Создать: `docs/reports/handshake.md` (в этом проекте)

**Интерфейс фичи.** Переменные сборки: `OWN_GRPC` (`хост:порт`), `OWN_SECURE` (`0` или `1`), `OWN_HTTP` (адрес
HTTP). Если `OWN_GRPC` не задана, фича возвращает `null` — сборка остаётся прежней.

**Что заменяется** (номера строк — в `reference/0.0.82/*.pretty.js`, для поиска места)

| Что | Где | На что |
|---|---|---|
| `defaultGrpcAddress: "api.ghostgpt.tech:30090"` | настройки бренда, `main:42015–42161` | `OWN_GRPC` |
| `grpcSecure: !1` у бренда ghostgpt | там же | `!0` при `OWN_SECURE=1` |
| `apiBaseUrl: "https://api.ghostgpt.tech"` | там же | `OWN_HTTP` |
| адрес Sentry `http://d94e52461bf110bb92ee62993de6519e@89.23.119.218:9000/2` | `main:9839`, `main:163330`, `renderer:8639` | пустая строка |
| второй адрес Sentry (`o447951.ingest.sentry.io`) | `renderer:267482` | пустая строка |
| ключ Statsig `client-VMjvZ…` | `renderer:181410` | запуск Statsig отключён; вызовы записи событий остаются и ничего не делают |
| `https://api.ghostgpt.tech/api/v1/user/referral-source` и `…/skip` | `renderer:89221`, `renderer:89243` | тот же путь на `OWN_HTTP` |
| `https://ghostgpt.tech/profile`, ссылка в сообщении о лимите, `supportUrl`, `webUrl`, `authUrl`, `profileUrl`, `subscriptionUrl` | `renderer:173359`, `197422`, `88904`, `215655`; настройки бренда | `OWN_HTTP` |
| режим экрана входа по умолчанию `"browser"` | `renderer:219826` | `"login"`; переключатель на вход через браузер скрыт |

**Проверки сборки** (выполняются после `./build.sh`, для обеих целей)
```bash
cd ../ghostgpt
OWN_GRPC=127.0.0.1:50051 OWN_SECURE=0 OWN_HTTP=http://127.0.0.1:8080 BUILD_DIR=/tmp/own-build ./build.sh
for t in linux windows; do
  ! grep -rIl -e 'ghostgpt\.tech' -e '89\.23\.119\.218' -e 'ingest\.sentry\.io/' -e 'client-VMjvZ' \
      /tmp/own-build/work/src-$t/.webpack || echo "FAIL $t"
done
```
Ожидается: сборка без ошибок, строк `FAIL` нет.

**Живая проверка на Linux** (нужен человек у экрана или управление через `--remote-debugging-port=9222`)
1. `CORE_URL=memory: DEV_ALLOW=<почта> DEV_FIXED_CODE=000000 npm run dev:node`
2. Запустить собранный клиент с чистым профилем и записью сети:
   `--user-data-dir=/tmp/own-profile --log-net-log=/tmp/own-netlog.json`.
3. Пройти: вход по коду `000000`; мастер настройки; виджет открыт; старт встречи; в журнале узла — открыта
   встреча и два аудиопотока; окно расшифровки открывается; стоп; в журнале — встреча закрыта.
4. Проверить журнал сети: все адреса — `127.0.0.1`.
   `node -e "const l=require('/tmp/own-netlog.json');const h=new Set();for(const e of l.events){const u=e.params&&e.params.url;if(u)h.add(new URL(u).host)}console.log([...h])"`
5. Записать в `docs/reports/handshake.md`: что прошло, какие сообщения об ошибках показал клиент, как выглядит
   пустая вкладка этапов при `showTracker: true`, какие заглушки пришлось поправить.

Если клиент показал ошибку от заглушки или при входе — исправить ответ в `stubs.ts` или `user.ts`, добавить
проверку с новым точным ответом и повторить.

**Шаги**
- [ ] Написать фичу патча
- [ ] Собрать; проверки сборки проходят для обеих целей
- [ ] Живая проверка на Linux по списку
- [ ] Отчёт `docs/reports/handshake.md`; правки заглушек с проверками, если понадобились
- [ ] Коммит в этом проекте: `docs: handshake report`. Проект `../ghostgpt` не под контролем версий — там коммита нет
