# Этап 2. Минимум ядра (T7–T13)

Итог этапа: настоящее ядро на PostgreSQL заменяет `MemoryCore`. Обе реализации проходят один и тот же
набор проверок интерфейса `CoreApi`.

Все проверки ядра работают с настоящей базой из `deploy/compose.dev.yml` (`npm run db:up`); каждая
проверочная пачка получает свою схему и удаляет её за собой.

---

### T7. Каркас ядра, база и миграции

**Файлы**
- Создать: `apps/core/package.json`, `apps/core/src/{config,db,migrate}.ts`, `apps/core/src/migrations/001_init.sql`
- Создать: `deploy/compose.dev.yml` (PostgreSQL, образ `pgvector/pgvector:pg16`, порт 54329, пользователь и база `ia`)
- Создать: `apps/core/test/helpers/db.ts`
- Проверки: `apps/core/test/migrate.test.ts`

**Интерфейсы — отдаёт**
```ts
export type Db = pg.Pool;
export function createDb(url: string, schema?: string): Db;          // schema задаёт search_path
export function migrate(db: Db): Promise<string[]>;                  // имена применённых миграций
export function testDb(): Promise<{ db: Db; drop(): Promise<void> }>;   // новая схема t_<случайное>, миграции применены
```

**Схема** (`001_init.sql`)
```sql
create table users (
  id uuid primary key, email text unique not null,
  role text not null default 'user' check (role in ('user','admin')),
  plan text not null default 'group', language text not null default 'ru',
  created_at timestamptz not null default now());
create table allowed_emails (email text primary key, added_at timestamptz not null default now());
create table login_codes (
  email text primary key, code_hash text not null, expires_at timestamptz not null,
  attempts_left int not null, sent_at timestamptz not null);
create table catalog_models (
  key text primary key, kind text not null check (kind in ('speech','text','vision')),
  provider text not null, model text not null, title text not null,
  features text[] not null default '{}', reasoning text not null default 'off',
  fallbacks text[] not null default '{}', first_token_deadline_ms int not null default 3000,
  enabled boolean not null default true, median_first_token_ms int);
create table app_defaults (name text primary key check (name in ('speech','text','vision','fast')), model_key text not null);
create table user_settings (
  user_id uuid primary key references users, speech_model text, text_model text, vision_model text,
  dual_answer boolean not null default false);
create table contexts (
  id uuid primary key, user_id uuid not null references users, active boolean not null default true,
  text text not null default '', terms text[] not null default '{}', fields jsonb not null default '{}',
  updated_at timestamptz not null default now());
create unique index contexts_one_active on contexts (user_id) where active;
create table meetings (
  id uuid primary key, user_id uuid not null references users, title text not null,
  started_at timestamptz not null, ended_at timestamptz,
  state text not null check (state in ('active','closed')),
  close_reason text check (close_reason in ('user','node','silence')),
  last_event_at timestamptz not null);
create index meetings_active on meetings (user_id) where state = 'active';
create table meeting_events (
  id uuid primary key, meeting_id uuid not null references meetings,
  at timestamptz not null, type text not null, payload jsonb not null);
create index meeting_events_feed on meeting_events (meeting_id, at);
create table latency_samples (
  id bigserial primary key, model text not null,
  source text not null check (source in ('probe','answer')), first_token_ms int not null, at timestamptz not null);
create index latency_samples_model_at on latency_samples (model, at);
create table files (
  key text primary key, meeting_id uuid not null references meetings,
  mime text not null, size int not null, created_at timestamptz not null default now());
```
Применённые миграции записываются в таблицу `schema_migrations (name text primary key, applied_at timestamptz)`.

**Проверки**
```ts
it('миграции применяются один раз', async () => {
  const db = createDb(TEST_URL, schema);
  expect(await migrate(db)).toEqual(['001_init.sql']);
  expect(await migrate(db)).toEqual([]);
});
it('созданы все таблицы', async () => {
  const { rows } = await db.query("select table_name from information_schema.tables where table_schema = current_schema()");
  expect(rows.map((r) => r.table_name).sort()).toEqual(['allowed_emails', 'app_defaults', 'catalog_models', 'contexts',
    'files', 'latency_samples', 'login_codes', 'meeting_events', 'meetings', 'schema_migrations', 'user_settings', 'users']);
});
it('у пользователя не может быть двух активных контекстов', async () => {
  await insertUser(db, 'u1'); await insertContext(db, 'u1');
  await expect(insertContext(db, 'u1')).rejects.toThrow(/contexts_one_active/);
});
```

**Шаги**
- [ ] Написать проверки
- [ ] `npm run db:up`; убедиться, что проверки падают: `migrate` не существует
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`
- [ ] Коммит: `feat(core): database schema and migrations`

---

### T8. Вход: разрешённые почты, коды, токены, письма

**Файлы**
- Создать: `apps/core/src/auth/{codes,tokens,mailer}.ts`
- Проверки: `apps/core/test/auth.test.ts`

**Интерфейсы — берёт:** `Db` (T7); `signToken`, `generateKeyPair`, `CoreError`, `UserDto` (T1).

**Интерфейсы — отдаёт**
```ts
// auth/codes.ts
export function normalizeEmail(s: string): string;                       // trim + нижний регистр
export function allowEmail(db: Db, email: string): Promise<void>;
export function disallowEmail(db: Db, email: string): Promise<void>;
export function listAllowed(db: Db): Promise<string[]>;
export function isAllowed(db: Db, email: string): Promise<boolean>;
export function requestCode(db: Db, email: string, now: Date, fixedCode?: string): Promise<{ code: string }>;   // not_allowed | code_already_sent
export function confirmCode(db: Db, email: string, code: string, now: Date): Promise<UserDto>;                  // invalid_code | not_allowed
// auth/tokens.ts
export function createSigner(privatePem: string): Promise<{ sign(user: UserDto, nowSec?: number): Promise<string>; jwks(): { keys: object[] } }>;
// auth/mailer.ts
export interface Mailer { sendCode(email: string, code: string): Promise<void> }
export function createMailer(a: { smtpUrl?: string; from?: string; production: boolean; log: Logger }): Mailer;
```
- Код — 6 цифр, хранится хэшем SHA-256; срок 10 минут; 5 попыток; новый код не чаще раза в минуту.
- Успешное подтверждение удаляет код и при первом входе создаёт пользователя и его пустой активный контекст.
- Токен живёт 30 дней.
- Без `smtpUrl`: вне `production` код пишется в журнал; в `production` `sendCode` бросает ошибку
  (код тогда выдаёт администратор командой из T13).

**Проверки**
```ts
const t0 = new Date('2026-11-13T10:00:00Z'); const plus = (s: number) => new Date(t0.getTime() + s * 1000);

it('код из 6 цифр; подтверждение создаёт пользователя один раз', async () => {
  await allowEmail(db, 'user@mail.ru');
  const { code } = await requestCode(db, 'user@mail.ru', t0);
  expect(code).toMatch(/^\d{6}$/);
  const u1 = await confirmCode(db, 'user@mail.ru', code, plus(5));
  const { code: c2 } = await requestCode(db, 'user@mail.ru', plus(120));
  expect((await confirmCode(db, 'user@mail.ru', c2, plus(125))).id).toBe(u1.id);
});
it('почта с заглавными буквами и пробелами — тот же пользователь', async () => {
  await allowEmail(db, ' User@Mail.RU ');
  const { code } = await requestCode(db, 'USER@mail.ru', t0);
  expect((await confirmCode(db, ' user@MAIL.ru', code, plus(1))).email).toBe('user@mail.ru');
});
it('почта не из списка — not_allowed', async () => {
  await expect(requestCode(db, 'x@y.z', t0)).rejects.toMatchObject({ code: 'not_allowed' });
});
it('повтор раньше минуты — code_already_sent, позже — новый код', async () => {
  await allowEmail(db, 'a@b.c'); await requestCode(db, 'a@b.c', t0);
  await expect(requestCode(db, 'a@b.c', plus(59))).rejects.toMatchObject({ code: 'code_already_sent' });
  await expect(requestCode(db, 'a@b.c', plus(61))).resolves.toBeDefined();
});
it('код живёт 10 минут и одноразовый', async () => {
  await allowEmail(db, 'a@b.c'); const { code } = await requestCode(db, 'a@b.c', t0);
  await expect(confirmCode(db, 'a@b.c', code, plus(601))).rejects.toMatchObject({ code: 'invalid_code' });
  const { code: c2 } = await requestCode(db, 'a@b.c', plus(700));
  await confirmCode(db, 'a@b.c', c2, plus(701));
  await expect(confirmCode(db, 'a@b.c', c2, plus(702))).rejects.toMatchObject({ code: 'invalid_code' });
});
it('после 5 неверных попыток верный код не принимается', async () => {
  await allowEmail(db, 'a@b.c'); const { code } = await requestCode(db, 'a@b.c', t0);
  for (let i = 0; i < 5; i++) await expect(confirmCode(db, 'a@b.c', 'x', plus(1))).rejects.toMatchObject({ code: 'invalid_code' });
  await expect(confirmCode(db, 'a@b.c', code, plus(2))).rejects.toMatchObject({ code: 'invalid_code' });
});
it('исключённая почта не получает код', async () => {
  await allowEmail(db, 'a@b.c'); await disallowEmail(db, 'a@b.c');
  await expect(requestCode(db, 'a@b.c', t0)).rejects.toMatchObject({ code: 'not_allowed' });
});
it('токен подписчика проверяется его же ключами и живёт 30 дней', async () => {
  const s = await createSigner((await generateKeyPair()).privatePem);
  const t = await s.sign({ id: 'u1', email: 'a@b.c', role: 'user', createdAt: '' }, 1000);
  expect(await verifyToken(s.jwks(), t, 1000 + 30 * 86400 - 1)).toMatchObject({ userId: 'u1' });
  await expect(verifyToken(s.jwks(), t, 1000 + 30 * 86400 + 1)).rejects.toThrow();
});
it('без SMTP в production письмо не уходит и код в журнал не пишется', async () => {
  const lines: string[] = [];
  const m = createMailer({ production: true, log: captureLog(lines) });
  await expect(m.sendCode('a@b.c', '123456')).rejects.toThrow();
  expect(lines.join('\n')).not.toContain('123456');
});
```

**Шаги**
- [ ] Написать проверки
- [ ] Убедиться, что падают: модулей нет
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`
- [ ] Коммит: `feat(core): email-code login, allowlist and tokens`

---

### T9. Каталог, настройки, контекст, снимок

**Файлы**
- Создать: `apps/core/src/{catalog,settings,contexts,snapshot}.ts`, `config/catalog.dev.yaml`
- Изменить: `packages/shared/src/core-api.ts` (код ошибки `invalid`), `apps/node/src/compat/errors.ts` (`invalid` → код 3, текст из ошибки)
- Проверки: `apps/core/test/{catalog,snapshot}.test.ts`

**Интерфейсы — отдаёт**
```ts
// catalog.ts
export interface CatalogEntry { key: string; kind: 'speech' | 'text' | 'vision'; provider: string; model: string; title: string;
  features?: string[]; reasoning?: Reasoning; fallbacks?: string[]; firstTokenDeadlineMs?: number }
export interface CatalogFile { defaults: { speech: string; text: string; vision: string; fast: string }; models: CatalogEntry[] }
export function parseCatalog(yamlText: string): CatalogFile;                 // бросает Error со списком всех нарушений
export function syncCatalog(db: Db, file: CatalogFile): Promise<{ upserted: number; disabled: number }>;
export function listCatalog(db: Db, opts?: { enabledOnly?: boolean }): Promise<CatalogModelDto[]>;
export function setEnabled(db: Db, key: string, enabled: boolean): Promise<void>;   // not_found
// settings.ts
export function setModel(db: Db, userId: string, kind: 'speech' | 'text' | 'vision', key: string): Promise<void>;   // invalid
export function setDualAnswer(db: Db, userId: string, on: boolean): Promise<void>;
export function getLanguage(db: Db, userId: string): Promise<string>;
export function setLanguage(db: Db, userId: string, language: string): Promise<void>;       // invalid, если не 'ru' и не 'en'
// contexts.ts
export function getContext(db: Db, userId: string): Promise<{ text: string; terms: string[] }>;
export function setContextText(db: Db, userId: string, text: string): Promise<void>;        // invalid, если длиннее 20 000 знаков
export function setContextTerms(db: Db, userId: string, terms: string[]): Promise<void>;    // invalid, если больше 100 терминов
export function clearContext(db: Db, userId: string): Promise<void>;
// snapshot.ts
export function buildSnapshot(db: Db, userId: string, meetingId: string): Promise<Snapshot>;
```

**Правила каталога** (`parseCatalog`)
- ключи уникальны; `kind`, `reasoning` — из допустимых значений; `firstTokenDeadlineMs` по умолчанию 3000;
- у каждой записи `text` и `vision` ровно две запасные: существуют, того же вида, не она сама, разные;
- четыре значения `defaults` существуют; `speech` — вида `speech`, `vision` — вида `vision`, `text` и `fast` — вида `text`.

`syncCatalog` обновляет и добавляет записи из файла, отсутствующие в файле выключает, значения по умолчанию
пишет в `app_defaults`.

**Правила снимка**
- Модель вида: выбор пользователя, если он задан и модель включена; иначе модель по умолчанию.
- Запасные: запасные записи, оставшиеся включёнными; недостающие до двух добираются из `defaults.text`
  (для скриншотов — `defaults.vision`) и `defaults.fast`, без повторов и без основной модели.
- `models.fast` — `defaults.fast`.

`config/catalog.dev.yaml` — подставной каталог: `fake-speech` (речь); `fake-fast`, `fake-smart`, `fake-backup`
(текст); `fake-vision`, `fake-vision-2`, `fake-vision-3` (скриншоты); провайдер у всех `fake`; значения по
умолчанию: `fake-speech`, `fake-smart`, `fake-vision`, `fake-fast`.

**Проверки**
```ts
it('подставной каталог проходит проверку', () => {
  expect(parseCatalog(readFileSync('config/catalog.dev.yaml', 'utf8')).models).toHaveLength(7);
});
it('нарушения перечисляются все сразу', () => {
  const bad = `defaults: {speech: s, text: a, vision: v, fast: nope}
models:
  - {key: s, kind: speech, provider: fake, model: m, title: S}
  - {key: a, kind: text, provider: fake, model: m, title: A, fallbacks: [a]}
  - {key: v, kind: vision, provider: fake, model: m, title: V, fallbacks: [a, s]}`;
  expect(() => parseCatalog(bad)).toThrow(/a: .*две запасные[\s\S]*v: .*того же вида[\s\S]*fast/);
});
it('модели, исчезнувшие из файла, выключаются', async () => {
  await syncCatalog(db, dev); await syncCatalog(db, without(dev, 'fake-backup'));
  expect((await listCatalog(db)).find((m) => m.key === 'fake-backup')!.enabled).toBe(false);
});
it('снимок: значения по умолчанию', async () => {
  const s = await buildSnapshot(db, userId, 'm1');
  expect(s.models.text.primary.key).toBe('fake-smart');
  expect(s.models.text.fallbacks.map((f) => f.key)).toEqual(['fake-fast', 'fake-backup']);
  expect(s.models.fast.key).toBe('fake-fast'); expect(s.settings.dualAnswer).toBe(false); expect(s.language).toBe('ru');
});
it('снимок: выбор пользователя; выключенная модель заменяется моделью по умолчанию', async () => {
  await setModel(db, userId, 'text', 'fake-backup');
  expect((await buildSnapshot(db, userId, 'm1')).models.text.primary.key).toBe('fake-backup');
  await setEnabled(db, 'fake-backup', false);
  expect((await buildSnapshot(db, userId, 'm1')).models.text.primary.key).toBe('fake-smart');
});
it('снимок: выключенная запасная добирается из значений по умолчанию', async () => {
  await setEnabled(db, 'fake-backup', false);
  const f = (await buildSnapshot(db, userId, 'm1')).models.text.fallbacks.map((x) => x.key);
  expect(f).toHaveLength(2); expect(f).toContain('fake-fast'); expect(f).not.toContain('fake-backup');
});
it('модель чужого вида выбрать нельзя', async () => {
  await expect(setModel(db, userId, 'text', 'fake-speech')).rejects.toMatchObject({ code: 'invalid' });
});
it('контекст: текст, термины, очистка, предел длины', async () => {
  await setContextText(db, userId, 'Go, 5 лет'); await setContextTerms(db, userId, ['goroutine', 'Kafka']);
  expect(await getContext(db, userId)).toEqual({ text: 'Go, 5 лет', terms: ['goroutine', 'Kafka'] });
  await clearContext(db, userId);
  expect(await getContext(db, userId)).toEqual({ text: '', terms: [] });
  await expect(setContextText(db, userId, 'x'.repeat(20001))).rejects.toMatchObject({ code: 'invalid' });
});
```

**Шаги**
- [ ] Написать проверки
- [ ] Убедиться, что падают: модулей нет
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`
- [ ] Коммит: `feat(core): model catalog, user settings, context and snapshot`

---

### T10. Встречи, события, замеры, файлы

**Файлы**
- Создать: `apps/core/src/{meetings,events,latency,files}.ts`
- Проверки: `apps/core/test/{meetings,events,files}.test.ts`

**Интерфейсы — берёт:** `buildSnapshot`, `isAllowed`.

**Интерфейсы — отдаёт**
```ts
// meetings.ts
export function openMeeting(db: Db, a: { userId: string; title: string; now: Date }): Promise<Snapshot>;      // access_denied
export function resumeMeeting(db: Db, meetingId: string, now: Date): Promise<{ snapshot: Snapshot; events: MeetingEvent[] }>;   // not_resumable
export function closeMeeting(db: Db, meetingId: string, reason: 'user' | 'node' | 'silence', now: Date): Promise<void>;        // повтор безвреден
export function listActive(db: Db): Promise<{ id: string; userId: string; email: string; startedAt: Date; lastEventAt: Date }[]>;
export function closeSilent(db: Db, now: Date, olderThanMs: number): Promise<number>;
// events.ts
export function ingestEvents(db: Db, events: MeetingEvent[], now: Date): Promise<{ accepted: number }>;
export function meetingFeed(db: Db, meetingId: string): Promise<MeetingEvent[]>;      // по возрастанию at
// latency.ts
export function addSamples(db: Db, source: 'probe' | 'answer', samples: { model: string; firstTokenMs: number; at: number }[]): Promise<void>;
export function recomputeMedians(db: Db, now: Date): Promise<void>;                    // медиана за 24 часа; нет замеров — null
// files.ts
export function saveFile(db: Db, dir: string, a: { meetingId: string; mime: string; data: Buffer }): Promise<{ key: string }>;   // invalid
export function readFile(db: Db, dir: string, key: string): Promise<{ mime: string; data: Buffer }>;                           // not_found
```
- `openMeeting`: почта пользователя не в списке разрешённых — `access_denied`. Прежние активные встречи
  пользователя закрываются с причиной `user`.
- `resumeMeeting`: активная — как есть; закрытая с причиной `silence` — открывается снова; остальные и
  неизвестные — `not_resumable`. `events` — последние 200 событий типов `utterance`, `request`, `answer`.
- `ingestEvents`: повтор по `id` не создаёт дубль; у встречи обновляется `last_event_at`; события неизвестной
  встречи пропускаются; из события `answer` с отметками `request` и `modelFirst` и исходом `done` добавляется
  замер (`answer`, `modelFirst − request`).
- `saveFile`: только `image/jpeg` и `image/png`, не больше 10 485 760 байт; ключ `<встреча>/<uuid>.<jpg|png>`.

**Проверки**
```ts
it('вторая встреча закрывает первую с причиной user', async () => {
  const a = await openMeeting(db, { userId, title: 'a', now: t0 });
  const b = await openMeeting(db, { userId, title: 'b', now: plus(60) });
  expect(await row(db, a.meetingId)).toMatchObject({ state: 'closed', close_reason: 'user' });
  expect((await listActive(db)).map((m) => m.id)).toEqual([b.meetingId]);
});
it('исключённый из списка не может открыть встречу', async () => {
  await disallowEmail(db, email);
  await expect(openMeeting(db, { userId, title: 'a', now: t0 })).rejects.toMatchObject({ code: 'access_denied' });
});
it('закрытая по молчанию продолжается, закрытая пользователем — нет', async () => {
  const a = await openMeeting(db, { userId, title: 'a', now: t0 });
  expect(await closeSilent(db, plus(2 * 3600 + 1), 2 * 3600 * 1000)).toBe(1);
  expect((await resumeMeeting(db, a.meetingId, plus(7300))).snapshot.meetingId).toBe(a.meetingId);
  expect(await row(db, a.meetingId)).toMatchObject({ state: 'active', close_reason: null });
  await closeMeeting(db, a.meetingId, 'user', plus(7400));
  await expect(resumeMeeting(db, a.meetingId, plus(7500))).rejects.toMatchObject({ code: 'not_resumable' });
  await expect(resumeMeeting(db, newId(), t0)).rejects.toMatchObject({ code: 'not_resumable' });
});
it('отметка «встреча жива» не даёт закрыть по молчанию', async () => {
  const a = await openMeeting(db, { userId, title: 'a', now: t0 });
  await ingestEvents(db, [alive(a.meetingId, plus(7000))], plus(7000));
  expect(await closeSilent(db, plus(7300), 2 * 3600 * 1000)).toBe(0);
});
it('повтор события не создаёт дубль; порядок ленты — по времени узла', async () => {
  const m = (await openMeeting(db, { userId, title: 'a', now: t0 })).meetingId;
  const e1 = utter(m, 2000, 'второй'), e0 = utter(m, 1000, 'первый');
  expect(await ingestEvents(db, [e1, e0, e1], t0)).toEqual({ accepted: 2 });
  expect(await ingestEvents(db, [e1], t0)).toEqual({ accepted: 0 });
  expect((await meetingFeed(db, m)).map((e: any) => e.text)).toEqual(['первый', 'второй']);
});
it('события неизвестной встречи пропускаются без ошибки', async () => {
  expect(await ingestEvents(db, [utter(newId(), 1, 'x')], t0)).toEqual({ accepted: 0 });
});
it('ответ даёт замер скорости, медиана считается за сутки', async () => {
  const m = (await openMeeting(db, { userId, title: 'a', now: t0 })).meetingId;
  await ingestEvents(db, [answer(m, { model: 'fake-smart', request: 1000, modelFirst: 1900, outcome: 'done' })], t0);
  await addSamples(db, 'probe', [{ model: 'fake-smart', firstTokenMs: 1100, at: t0.getTime() },
                                 { model: 'fake-smart', firstTokenMs: 5000, at: t0.getTime() - 25 * 3600 * 1000 }]);
  await recomputeMedians(db, t0);
  expect((await listCatalog(db)).find((x) => x.key === 'fake-smart')!.medianFirstTokenMs).toBe(1000);
});
it('файл сохраняется и читается; чужой тип и слишком большой отклоняются', async () => {
  const m = (await openMeeting(db, { userId, title: 'a', now: t0 })).meetingId;
  const { key } = await saveFile(db, dir, { meetingId: m, mime: 'image/jpeg', data: Buffer.from([1, 2, 3]) });
  expect(key).toMatch(new RegExp(`^${m}/[0-9a-f-]{36}\\.jpg$`));
  expect((await readFile(db, dir, key)).data).toEqual(Buffer.from([1, 2, 3]));
  await expect(saveFile(db, dir, { meetingId: m, mime: 'text/html', data: Buffer.from('x') })).rejects.toMatchObject({ code: 'invalid' });
  await expect(saveFile(db, dir, { meetingId: m, mime: 'image/png', data: Buffer.alloc(10485761) })).rejects.toMatchObject({ code: 'invalid' });
});
```

**Шаги**
- [ ] Написать проверки
- [ ] Убедиться, что падают: модулей нет
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`
- [ ] Коммит: `feat(core): meetings, event feed, latency samples and file storage`

---

### T11. Внутренний API и его клиент на узле

**Файлы**
- Создать: `apps/core/src/http.ts`, `apps/core/src/main.ts`, `apps/node/src/core/http-core.ts`
- Создать: `packages/shared/src/testkit/core-contract.ts`
- Изменить: `apps/node/src/main.ts` (при `CORE_URL=http…` — `HttpCore`)
- Проверки: `apps/core/test/http.contract.test.ts`, `apps/node/test/core/memory-core.contract.test.ts`, `apps/core/test/http.test.ts`

**Интерфейсы — отдаёт**
```ts
// apps/core/src/http.ts
export function createCoreApp(a: { db: Db; signer: Signer; mailer: Mailer; config: CoreConfig; log: Logger }): FastifyInstance;
// apps/node/src/core/http-core.ts
export class HttpCore implements CoreApi { constructor(a: { url: string; secret: string }) }
// packages/shared/src/testkit/core-contract.ts — один набор проверок для любой реализации CoreApi
export function coreContract(name: string, make: () => Promise<{ core: CoreApi; allow(email: string): Promise<void>;
  codeFor(email: string): Promise<string>; cleanup(): Promise<void> }>): void;
```

**Маршруты** (все под `/internal`, JSON; заголовок `x-node-secret` обязателен, иначе 401)

| Метод `CoreApi` | Маршрут |
|---|---|
| `startLogin` | `POST /auth/start` `{ email }` |
| `confirmLogin` | `POST /auth/confirm` `{ email, code }` → `{ token, user }` |
| `jwks` | `GET /auth/jwks` |
| `getLanguage`, `setLanguage` | `GET`, `PUT /users/:id/language` |
| `getContext`, `setContextText`, `clearContext` | `GET`, `PUT`, `DELETE /users/:id/context` |
| `openMeeting` | `POST /meetings` `{ userId, title }` → `Snapshot` |
| `resumeMeeting` | `GET /meetings/:id/resume` |
| `closeMeeting` | `POST /meetings/:id/close` `{ reason }` |
| `pushEvents` | `POST /events` `{ events }` |
| `pushLatency` | `POST /latency` `{ samples }` |
| `saveFile` | `POST /files?meetingId=…`, тело — байты, тип в `content-type`; предел тела 11 МБ |
| `catalog` | `GET /catalog` — только включённые |

- Ошибки: тело `{ error: <код>, message }`; статус 403 — `not_allowed`, `access_denied`; 409 — `code_already_sent`,
  `not_resumable`; 400 — `invalid_code`, `invalid`; 404 — `not_found`.
- `HttpCore`: постоянные соединения; срок вызова 5 с (события и файлы — 10 с); сетевой сбой, срок и любой
  неописанный статус — `CoreError('unavailable')`.
- `GET /healthz` — без секрета, `{ ok: true }` после успешного запроса к базе.
- `main.ts` ядра: миграции, приложение на `PORT`, штатная остановка по `SIGTERM`.

**Набор проверок интерфейса** (`coreContract`) — минимум:
```ts
it('вход: код, токен проверяется ключами jwks');
it('вход: not_allowed, code_already_sent, invalid_code');
it('язык: по умолчанию ru; set en → get en; set xx → invalid');
it('контекст: set → get → clear');
it('openMeeting возвращает снимок с тремя видами моделей и двумя запасными у текста');
it('вторая встреча пользователя делает первую not_resumable');
it('pushEvents дважды с теми же событиями → resumeMeeting отдаёт каждое один раз, по порядку at');
it('resumeMeeting неизвестной встречи → not_resumable');
it('closeMeeting дважды не бросает');
it('saveFile возвращает ключ, начинающийся с номера встречи');
it('catalog отдаёт только включённые модели');
it('pushLatency принимает пустой и непустой список');
```
Каждая проверка пишется один раз и выполняется для `MemoryCore` и для `HttpCore` с настоящим ядром.
Расхождение чинится в той реализации, которая отступила от правил T8–T10.

**Проверки только HTTP**
```ts
it('без секрета и с чужим секретом — 401', async () => {
  expect((await app.inject({ method: 'GET', url: '/internal/catalog' })).statusCode).toBe(401);
  expect((await app.inject({ method: 'GET', url: '/internal/catalog', headers: { 'x-node-secret': 'no' } })).statusCode).toBe(401);
});
it('ядро выключено — CoreError unavailable', async () => {
  await expect(new HttpCore({ url: 'http://127.0.0.1:1', secret: 's' }).catalog()).rejects.toMatchObject({ code: 'unavailable' });
});
it('неверное тело — 400 invalid', async () => {
  const r = await app.inject({ method: 'POST', url: '/internal/events', headers: h, payload: { events: [{ type: 'nope' }] } });
  expect(r.statusCode).toBe(400); expect(r.json().error).toBe('invalid');
});
```

**Шаги**
- [ ] Написать набор `coreContract` и проверки HTTP
- [ ] Убедиться: для `MemoryCore` набор проходит или показывает расхождения; для `HttpCore` падает — приложения нет
- [ ] Реализовать; выровнять `MemoryCore`
- [ ] `npm test`, `npm run typecheck`
- [ ] Коммит: `feat(core): internal api, node client and shared contract tests`

---

### T12. Фоновые задачи ядра

**Файлы**
- Создать: `apps/core/src/jobs.ts`
- Изменить: `apps/core/src/main.ts`
- Проверки: `apps/core/test/jobs.test.ts`

**Интерфейсы — отдаёт**
```ts
export function runCleanup(db: Db, now: Date): Promise<number>;        // удаляет истёкшие коды, возвращает число
export function runSilenceClose(db: Db, now: Date): Promise<number>;   // closeSilent(db, now, 2 часа)
export function runMedians(db: Db, now: Date): Promise<void>;          // recomputeMedians
export function startJobs(a: { db: Db; log: Logger }): { stop(): void };   // чистка — раз в 10 минут, молчание — раз в 5, медианы — раз в 10
```
Сбой одной задачи пишется в журнал и не останавливает остальные.

**Проверки**
```ts
it('чистка удаляет только истёкшие коды', async () => {
  await allowEmail(db, 'a@b.c'); await allowEmail(db, 'd@e.f');
  await requestCode(db, 'a@b.c', t0); await requestCode(db, 'd@e.f', plus(500));
  expect(await runCleanup(db, plus(601))).toBe(1);
});
it('молчание: встреча без событий 2 часа закрывается с причиной silence', async () => {
  const m = await openMeeting(db, { userId, title: 'a', now: t0 });
  expect(await runSilenceClose(db, plus(7199))).toBe(0);
  expect(await runSilenceClose(db, plus(7201))).toBe(1);
  expect(await row(db, m.meetingId)).toMatchObject({ state: 'closed', close_reason: 'silence' });
});
it('сбой одной задачи не останавливает планировщик', async () => {
  vi.useFakeTimers();
  const jobs = startJobs({ db: brokenDb, log });
  await vi.advanceTimersByTimeAsync(11 * 60 * 1000);
  expect(log.errors.length).toBeGreaterThan(0);
  jobs.stop();
});
```

**Шаги**
- [ ] Написать проверки
- [ ] Убедиться, что падают: модуля нет
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`
- [ ] Коммит: `feat(core): background jobs`

---

### T13. Команда администратора

**Файлы**
- Создать: `apps/core/src/cli.ts`
- Изменить: `package.json` (скрипт `admin`: `tsx apps/core/src/cli.ts`)
- Проверки: `apps/core/test/cli.test.ts`

**Интерфейсы — отдаёт**
```ts
export function runCli(argv: string[], a: { db: Db; signer: Signer; out(line: string): void }): Promise<number>;   // код выхода
```

**Команды**

| Команда | Действие |
|---|---|
| `allow add\|remove <почта>`, `allow list` | список разрешённых почт |
| `code issue <почта>` | выдаёт и печатает код входа (минуя письмо и ограничение «раз в минуту») |
| `user show <почта>` | пользователь, его модели, язык, «два ответа» |
| `user set-model <почта> speech\|text\|vision <ключ>` | выбор модели |
| `user set <почта> language ru\|en`, `user set <почта> dual on\|off` | язык ответа, два ответа |
| `context set <почта> --file <путь>`, `context terms <почта> <a,b,c>`, `context show <почта>` | контекст |
| `catalog sync <файл>`, `catalog enable\|disable <ключ>`, `catalog list` | каталог; `list` печатает ключ, вид, включена ли, медиану скорости |
| `meetings active`, `meetings show <номер>` | идущие встречи; лента встречи с отметками времени |

Отчёт о скорости (`latency report`) добавляется в T27. Неизвестная команда и ошибка — код выхода 1
и одна строка с причиной. Команды с почтой работают и до первого входа пользователя: `user` и `context`
создают пользователя, если почта в списке разрешённых.

**Проверки**
```ts
const run = async (...argv: string[]) => { const out: string[] = []; const code = await runCli(argv, { db, signer, out: (l) => out.push(l) }); return { code, out }; };

it('список разрешённых', async () => {
  await run('allow', 'add', 'A@b.c');
  expect((await run('allow', 'list')).out).toEqual(['a@b.c']);
  await run('allow', 'remove', 'a@b.c');
  expect((await run('allow', 'list')).out).toEqual([]);
});
it('код вручную подходит для входа', async () => {
  await run('allow', 'add', 'a@b.c');
  const { out } = await run('code', 'issue', 'a@b.c');
  expect((await confirmCode(db, 'a@b.c', out[0], new Date())).email).toBe('a@b.c');
});
it('модель, язык, два ответа попадают в снимок', async () => {
  await run('catalog', 'sync', 'config/catalog.dev.yaml'); await run('allow', 'add', 'a@b.c');
  expect((await run('user', 'set-model', 'a@b.c', 'text', 'fake-backup')).code).toBe(0);
  await run('user', 'set', 'a@b.c', 'language', 'en'); await run('user', 'set', 'a@b.c', 'dual', 'on');
  const s = await buildSnapshot(db, await userIdOf(db, 'a@b.c'), 'm1');
  expect([s.models.text.primary.key, s.language, s.settings.dualAnswer]).toEqual(['fake-backup', 'en', true]);
});
it('контекст из файла и термины', async () => {
  writeFileSync(tmp, 'Go, 5 лет'); await run('allow', 'add', 'a@b.c');
  await run('context', 'set', 'a@b.c', '--file', tmp); await run('context', 'terms', 'a@b.c', 'goroutine,Kafka');
  expect(await getContext(db, await userIdOf(db, 'a@b.c'))).toEqual({ text: 'Go, 5 лет', terms: ['goroutine', 'Kafka'] });
});
it('ошибки дают код 1 и одну строку', async () => {
  const r = await run('user', 'set-model', 'nobody@x.y', 'text', 'fake-fast');
  expect(r.code).toBe(1); expect(r.out).toHaveLength(1);
  expect((await run('nonsense')).code).toBe(1);
});
it('meetings show печатает ленту по порядку', async () => {
  const m = (await openMeeting(db, { userId, title: 'a', now: t0 })).meetingId;
  await ingestEvents(db, [utter(m, 1000, 'первый'), utter(m, 2000, 'второй')], t0);
  const { out } = await run('meetings', 'show', m);
  expect(out.findIndex((l) => l.includes('первый'))).toBeLessThan(out.findIndex((l) => l.includes('второй')));
});
```

**Шаги**
- [ ] Написать проверки
- [ ] Убедиться, что падают: модуля нет
- [ ] Реализовать
- [ ] `npm test`, `npm run typecheck`
- [ ] Проверка вручную: ядро и узел подняты с настоящей базой (`CORE_URL=http://127.0.0.1:8090`), почта добавлена командой, вход настоящим клиентом проходит
- [ ] Коммит: `feat(core): admin command`
