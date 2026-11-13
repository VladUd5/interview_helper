# Этап 8. Развёртывание и приёмка (T37–T39)

Итог этапа: система развёрнута на машине в Европе, клиент на Linux и Windows работает с ней из РФ без VPN,
есть отчёт о скорости на настоящих провайдерах.

T37 и T38 выполняются без сервера — на локальном стенде. T39 требует машины, домена, ключей и Windows.

---

### T37. Контейнеры и обратный прокси

**Файлы**
- Создать: `deploy/Dockerfile.node`, `deploy/Dockerfile.core`, `deploy/compose.yml`, `deploy/Caddyfile`, `deploy/.env.example`
- Изменить: `package.json` (скрипт `build`: `tsc -b`), `tools/testclient/src/client.ts` (параметр `caFile`),
  `tools/testclient/src/main.ts` (флаги `--ca <файл>` и `--expect-no-reconnect`: код выхода 1, если аудиопоток
  хоть раз оборвался)
- Проверки: `deploy/test/stack.sh`

**Состав `compose.yml`**

| Сервис | Образ | Сети | Наружу |
|---|---|---|---|
| `proxy` | `caddy:2` | `edge` | 443, 80 |
| `node` | из `Dockerfile.node` | `edge`, `internal` | нет |
| `core` | из `Dockerfile.core` | `internal` | нет |
| `db` | `pgvector/pgvector:pg16` | `internal` | нет |

- Тома: данные базы, файлы ядра (`FILES_DIR`), данные Caddy.
- Проверки живости: `core` и `node` — `GET /healthz`; `db` — `pg_isready`. `node` ждёт `core`, `core` ждёт `db`.
- Общие пакеты (`@ia/shared`) сейчас отдают исходники (`src/index.ts`) — это работает под vitest и tsx, но не
  под обычным Node. Для образов: в `exports` пакета два условия — `development` → `src/index.ts`,
  по умолчанию → `dist/index.js`; vitest и скрипты разработки запускаются с условием `development`.
- Образы: сборка `npm ci` и `npm run build`, запуск `node dist/main.js` от непривилегированного пользователя;
  в образ узла входят `apps/node/prompts`, `config/quick-actions.yaml`, `proto/`; в образ ядра — `config/catalog.yaml`.
- `Caddyfile`: домен из `DOMAIN`; запросы с `Content-Type: application/grpc*` — на `h2c://node:50051` с немедленной
  пересылкой (`flush_interval -1`) и без срока чтения; запросы `/api/v1/*` — на `node:8080`; всё остальное — 404.
  `/healthz` и `/metrics` наружу не отдаются.
- `deploy/.env.example` перечисляет все переменные из `README.md` без значений, плюс `DOMAIN`.
- `TestClient` с `secure: true` принимает `caFile` — корневой сертификат для локального стенда.

**Проверка** `deploy/test/stack.sh` (локальный стенд: `DOMAIN=localhost`, подставные провайдеры, `DEV_FIXED_CODE=000000`)
```bash
docker compose -f deploy/compose.yml --env-file deploy/test/stack.env up -d --build --wait
docker compose -f deploy/compose.yml exec core node dist/cli.js catalog sync config/catalog.dev.yaml
docker compose -f deploy/compose.yml exec core node dist/cli.js allow add user@mail.ru
# 1. сквозной путь через TLS и прокси
npx tsx tools/testclient/src/main.ts --addr localhost:443 --secure --ca "$CADDY_ROOT" \
    --email user@mail.ru --code 000000 --them deploy/test/silence-20s.wav
# 2. наружу открыто только нужное
test "$(curl -sk -o /dev/null -w '%{http_code}' https://localhost/api/v1/audio/capabilities)" = 200
test "$(curl -sk -o /dev/null -w '%{http_code}' https://localhost/healthz)" = 404
test "$(curl -sk -o /dev/null -w '%{http_code}' https://localhost/metrics)" = 404
test "$(curl -sk -o /dev/null -w '%{http_code}' https://localhost/internal/catalog)" = 404
# 3. ядро и база не слушают на хосте
! nc -z 127.0.0.1 8090 && ! nc -z 127.0.0.1 5432
# 4. долгий поток: 10 минут звука, вопрос на 9:30, без переподключений
npx tsx tools/testclient/src/main.ts --addr localhost:443 --secure --ca "$CADDY_ROOT" \
    --email user@mail.ru --code 000000 --them deploy/test/silence-600s.wav --expect-no-reconnect
```
Ожидается: все команды завершаются с кодом 0. Сценарий подставной речи для стенда содержит вопрос на 5-й
секунде и на 570-й. Файлы тишины создаются скриптом (`ffmpeg -f lavfi -i anullsrc=r=16000:cl=mono -t <сек> -c:a pcm_s16le`)
и в репозиторий не кладутся.

Если пункт 4 не проходит из-за прокси и настройкой Caddy это не лечится — перейти на запасной вариант проекта
(7.5): узел сам завершает TLS на 443, прокси остаётся только для HTTP. Решение и причину записать в `docs/ops.md`.

**Шаги**
- [ ] Написать `deploy/test/stack.sh` и `stack.env`
- [ ] Убедиться, что падает: файлов развёртывания нет
- [ ] Реализовать
- [ ] `deploy/test/stack.sh` проходит целиком; `npm test`, `npm run typecheck`
- [ ] Коммит: `feat(deploy): containers, compose stack and tls proxy`

---

### T38. Резервные копии и памятка

**Файлы**
- Создать: `deploy/backup.sh`, `deploy/restore-check.sh`, `deploy/admin.sh`, `docs/ops.md`
- Проверки: `deploy/test/backup.sh`

**Правила**
- `backup.sh`: `pg_dump` базы в сжатый файл и архив каталога файлов; имя с датой; отправка по SSH на адрес из
  `BACKUP_SSH`; на сервере и на приёмнике хранятся последние 14 копий. Ненулевой код выхода при любом сбое.
  Запуск — раз в сутки по расписанию хоста.
- `restore-check.sh <копия>`: поднимает временную базу, восстанавливает копию, сверяет число строк в `users`,
  `meetings`, `meeting_events` с числами, записанными в копию при создании.
- `admin.sh` — короткая обёртка: `docker compose exec core node dist/cli.js "$@"`.
- `docs/ops.md` — разделы:
  1. Первое развёртывание: машина, DNS, `.env`, запуск, загрузка каталога, первая разрешённая почта.
  2. Обновление: `admin.sh meetings active` должно быть пусто; порядок перезапуска; что увидит пользователь,
     если обновили посреди встречи.
  3. Добавление тестера: почта, контекст из файла, термины, модели, язык.
  4. Установка клиента на Linux: сборка с `OWN_GRPC`, `OWN_SECURE=1`, `OWN_HTTP`, установка.
  5. Установка клиента на Windows: штатный GhostGPT 0.0.82, замена `app.asar` скриптом установки.
  6. Адрес узла заблокирован: смена записи DNS; запасной ретранслятор TCP перед узлом — готовые команды.
  7. Копии: где лежат, как проверить, как восстановить.
  8. Что смотреть при жалобе на скорость: `latency report`, `meetings show`.
  9. Ключи провайдеров: где задаются, как сменить.

**Проверка** `deploy/test/backup.sh` (на стенде из T37; приёмник — локальный каталог)
```bash
BACKUP_SSH=local:/tmp/ia-backups deploy/backup.sh
f=$(ls -t /tmp/ia-backups/*.tar.gz | head -1); test -s "$f"
deploy/restore-check.sh "$f"
for i in $(seq 1 16); do BACKUP_SSH=local:/tmp/ia-backups deploy/backup.sh; done
test "$(ls /tmp/ia-backups/*.tar.gz | wc -l)" = 14
```
Ожидается: код 0.

**Шаги**
- [ ] Написать проверку
- [ ] Убедиться, что падает: скриптов нет
- [ ] Реализовать; написать `docs/ops.md`
- [ ] `deploy/test/backup.sh` проходит
- [ ] Коммит: `feat(deploy): backups, admin wrapper and operations guide`

---

### T39. Приёмка на настоящем сервере

Нужны: машина в Европе, домен, SMTP, ключ Deepgram, ключ агрегатора, машина с Windows, записи 20 вопросов.
Каждый пункт заканчивается записью в `docs/reports/part1-acceptance.md`.

**Шаги**
- [ ] **Развёртывание** по `docs/ops.md`, раздел 1. `check-catalog.ts` проходит на боевом каталоге.
      Ожидается: `healthz` обоих сервисов отвечает, сертификат выпущен, вход по коду из письма работает.
- [ ] **Лимит соединений распознавания.** С согласия заказчика (платный звук, около 2 минут на 60 потоков):
      инструмент нагрузки с настоящим провайдером речи, 30 встреч, 2 минуты.
      Ожидается: все 60 соединений открыты. Если нет — действовать по порядку из проекта, раздел 13.
- [ ] **Из РФ без VPN:** проверочный клиент с российского подключения, встреча 30 минут, флаг `--expect-no-reconnect`.
      Ожидается: код 0.
- [ ] **Скорость на записях.** Проверочный клиент проигрывает 20 записей для каждой текстовой модели каталога
      (модель выбирается командой `user set-model`). Затем `admin.sh latency report --days 1`.
      Ожидается (проект 11.4): в отчёте медиана и 90-й перцентиль по каждой модели и шагу; добавка узла на
      95-м перцентиле ниже 50 мс; у каждого шага длиннее 100 мс в отчёте записано объяснение.
- [ ] **Таймер подтверждения.** Повторить замер на модели по умолчанию при `CONFIRM_TIMER_MS` 1000, 700, 500.
      В отчёт — медиана и доля отменённых подготовок для каждого значения. Значение выбирает заказчик.
- [ ] **Два ответа сразу.** Тот же замер с `dual on`. В отчёт — время первых слов против обычного режима.
- [ ] **Клиент на Linux:** список из проекта, раздел 11.3, целиком. Журнал сети клиента: ни одного чужого адреса.
- [ ] **Клиент на Windows:** тот же список. Это первая проверка сборки на настоящей Windows — найденные ошибки
      патча исправляются в `../ghostgpt` и перепроверяются.
- [ ] **`showTracker`:** по виду пустой вкладки этапов заказчик решает, оставить `true` или поставить `false`.
- [ ] **Резервная копия** настроена по расписанию; первая копия проверена `restore-check.sh`.
- [ ] **Настоящая встреча** заказчика и хотя бы одного тестера; после неё — `meetings show` и `latency report`.
- [ ] Коммит: `docs: part 1 acceptance report`

**Часть 1 принята, когда** в отчёте закрыты все пункты, а по открытым записано, что с ними делается.
