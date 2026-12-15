# GhostTalk: допуск коммерческого релиза

Целевой выпуск — **Linux x64 (.deb, проверенная X11-конфигурация)**. Совместимость с другими ОС и Wayland не заявляется. Пока нет полного GO, коммерческий режим и
`BILLING_ENABLED` выключены, на публичной странице отсутствуют неподтверждённые
ссылки. GO не запускает продажу, изменение production или публикацию автоматически.

## 1. Получить Linux-кандидат

В чистом checkout целевого коммита сверить версии Cargo, Cargo.lock и Tauri.
Идентификатор `local.replika.desktop`, бинарник и пакет `replika` сохранены для обновления.
На доверенном Linux x64 нужны Node из .nvmrc, Rust, cargo-tauri 2, SDK
display-affinity, C, Debian tooling, dev-пакеты GTK3, WebKitGTK 4.1, X11/Xext,
libpng, libayatana, librsvg, libssl и libxdo. Использовать проверенный HTTPS
origin без порта, завершающего слеша, параметров или IP.

```sh
export RELEASE_CORE_ORIGIN=https://ghosttalk.tech
npm ci
bash apps/desktop/packaging/prepare.sh --commercial
(cd apps/desktop && cargo tauri build --config tauri.commercial.conf.json --target x86_64-unknown-linux-gnu --bundles deb --no-sign -- --locked)
node tools/release/stage-candidate.mjs --platform linux --output "$candidate_dir"
```

Альтернатива: ручной workflow **Linux x64 release candidate** на изолированном
self-hosted runner `ghosttalk-linux-release` через environment `desktop-release-build`
только для доверенного ref. Из `unsigned-linux-x64` забрать пакет и
`candidate-linux.json`. Сверить origin, commit и SHA-256. Приватный ключ
подписи не требуется в CI. Сборка ничего не публикует.

## 2. Проверить приложение и стенд

На реальной Linux-системе или совместимой виртуальной машине:
- Установить на чистой системе, повторить после удаления. Проверить обновление
  поверх доверенной **0.1.15**, сохранность настроек и истории.
- Проверить почту/вход и восстановление сессии после перезапуска, отказ и
  выдачу разрешения на микрофон, раздельный микрофон и системный звук
  (наблюдать каждый канал отдельно), потерю устройства/разрешения,
  осознанный запуск/отмену снимка экрана. Проверить запуск/завершение встречи,
  историю и экспорт, ошибки провайдера без скрытого обхода или утечки данных.
  Фиксировать точную версию ОС, session type, WebView, версию и SHA-256 пакета.
- Поднять изолированный стенд: чистая БД и обновление копии предыдущей схемы
  с данными, миграции и pgvector; восстановление резервной копии БД **и файлов**
  с проверкой выборки; recovery зависших jobs, порядок развёртывания и откат.
  Проверить TLS, ограничения запросов, права секретов, ротацию и бюджет.
- Проверить раздельно readiness БД, транспорта Node, активных провайдеров,
  совместимого review/practice worker и его фактических моделей. Записать
  действительные SMTP-доставки, подтверждение merchant и оплату/возврат в
  sandbox; авторизованную реальную оплату/возврат — только если она требуется.
  Не включать непроверенный профиль/маршрут ради зелёного статуса. Контролировать
  latency, ошибки провайдеров, quota denials, возраст очереди worker, задержку
  оплаты/reconciliation, SMTP, outbox и БД; метрики только через закрытый доступ.
- Утвердить рынок и merchant, фискализацию, цены/лимиты/затраты, согласия,
  правила использования, retention/возвраты и работающий контакт поддержки.
  Проверки с прод-данными, реальными внешними провайдерами, почтой, деньгами
  или выпуском выполняет только уполномоченный оператор с разрешениями.

### Формат evidence (локальный файл, не публикуется)

Объект: `schemaVersion: 1`, `environment: "staging"`, `commit` (полный SHA),
`artifacts: {linux}` (значения — SHA-256 инсталляторов), `checks`.
Каждый ключ в `checks` — объект `{status, date, reference, measurements}`.
Для GO нужны `status: "pass"`, реальная UTC дата ISO 8601 не старше 14 суток,
короткий ID записи `reference` (без URL, секретов, PII) и заполненные результаты:

| ID | Обязательные поля в `measurements` |
| --- | --- |
| `database` | `freshInstall, upgrade, pgvector, migrations` |
| `backup-restore` | `isolated, database, files, sampledRecords` (>0), `mismatches` (=0) |
| `queue-recovery` | `bounded, recoveredJobs` (>0), `lostJobs` (=0) |
| `proxy` | `tls, requestLimits` |
| `secrets` | `permissionCheck, rotation` |
| `provider-config` | `approved, noTestProviders, costBudget, enabledRoutes` (ID всех реально включённых маршрутов) |
| `provider-smoke` | `routes`: массив объектов `{id, kind, samples, errorCount, p95Ms, coldSamples, warmSamples}` |
| `worker` | `compatible, actualReviewModel, actualPracticeModel` |
| `smtp` | `delivered` |
| `payment` | `merchantVerified, sandboxCharge, sandboxRefund, liveRequired`; если последняя отметка true — `liveCharge, liveRefund` |
| `staging` | `deployment, rollback, downloadsMatch` |
| `operator` | `market, merchant, pricing, legal, retention, refund, receipts, support, slo` |
| `native-linux` | `os` (описание реально измеренной системы), `arch: "x64"`, `baseline` (`"0.1.15"`), `freshInstall, upgrade, uninstallReinstall, loginRecovery, audioPermissions, dualChannel, screenshotAuthorization, startEndHistoryExport, providerFailureUi` |

Все не оговорённые отдельно значения — boolean true и фиксируются только
после фактического подтверждения. ID маршрутов inventory должны совпасть с
измеренными. Нужны виды `speech-microphone`, `speech-system`, `text`, `vision`,
`review`, `practice`, не менее 30 репрезентативных синтетических запросов на
маршрут, cold/warm и ≥95% успешных. Proposed SLO для подтверждения оператором:
p95 финальной речи ≤3000 мс на каждой дорожке, первого токена текста ≤10000 мс.
Для остальных маршрутов записать p95 соответствующей операции. В привязанных
записях сохранить окружение и протокол измерения, не исходное аудио или снимки.

## 3. Подписать и подтвердить доступность

На доверенной машине с чистым checkout целевого коммита выставить
`RELEASE_CORE_ORIGIN`, `RELEASE_PUBLIC_KEY_PEM` (доверенный Ed25519 SPKI PEM) и
для подписания `RELEASE_PRIVATE_KEY_PEM` (соответствующий закрытый ключ
оператора), передавая значения через защищённое окружение, без вывода.
Закрытый ключ не уходит в CI, репозиторий, Compose или каталог загрузок.
Публичный ключ для сервера и проверки должен поступить независимо от
пакетов. Не подставлять тестовые ключи и не брать доверенный ключ с того же
непроверенного канала, что скачанный пакет.

```sh
npm run -s release:sign -- --directory "$candidate_dir" --evidence "$evidence_json"
npm run -s release:verify -- --directory "$candidate_dir"
```

Первая команда подписывает только пакет с валидными native Linux
evidence, совпадающими commit, origin и checksum кандидатов. Это не разрешение
на открытие продаж. Подпись — Ed25519 от точных байтов `release-manifest.json`,
файл `release-manifest.sig` содержит base64. Манифест содержит версию, коммит,
названия, платформу, архитектуру, размер в байтах, SHA-256 и аттестацию для
файла. Хранилище кандидатов не должно быть доступно на запись другим
пользователям или процессам. После подписания убрать приватный ключ из среды.

В закрытом staging разместить в одном read-only для Core наборе ровно
манифест, подпись и один .deb. Настроить `DOWNLOADS_DIR` на этот
набор, указать доверенные `RELEASE_PUBLIC_KEY_PEM`, `RELEASE_BUILD_COMMIT` и `DESKTOP_LATEST_VERSION` в Core. Не копировать evidence
или кандидатные metadata в публичную папку. На реальных HTTP-маршрутах
проверить ссылку с очисткой cache, размеры и SHA-256 скачанных файлов
(и отказ для неверной подписи или подмены файла); зафиксировать `staging` evidence.
Проверить, что непройденные платформы не получают ссылки, а устаревшие
модели/провайдеры не показаны рабочими.

```sh
npm run -s release:check -- --directory "$candidate_dir" --evidence "$evidence_json"
```

Без `--test` команда допускает только evidence для staging. `--test` принимает
только локальную фикстуру с `environment: "test"`; такой GO не допускает
публикацию. `NO_GO` даёт ненулевой код и список причин; отсутствие артефактов,
ключа или проверенных данных не равно отказу самого продукта. Команда
офлайн сверяет переданные доказательства, но не производит эти проверки сама.
Если меняется коммит, версия или любой байт инсталлятора, повторить
необходимые проверки на новых артефактах.

После реального GO и отдельного разрешения развернуть тот же неизменяемый
набор и включить одобренное коммерческое предложение. Пользователь обновляется
вручную: сверить подпись и хеш скачанного файла до запуска, завершить активную
встречу, запустить .deb через системный пакетный менеджер  поверх прежней версии. Не обходить предупреждения ОС. При
откате закрыть продажу и загрузки, прекратить приём новых сессий, восстановить
заранее проверенную совместимую версию сервиса и набор пакетов; если требуется
откат БД, использовать проверенную копию и процедуру восстановления записей
сверки оплат. Сохранить исходные данные и журнал причин отката.
