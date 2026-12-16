# Эксплуатация части 1

## 10. Закрытая beta по домену и IP (ghosttalk.tech, 201.50.112.5)

Эта процедура заменяет раздел 1 только для частной beta. Публичный доступ — TCP
80/443 на Caddy; SSH остаётся по ключу. DNS для `ghosttalk.tech` и `www`
разрешается в `201.50.112.5`. Caddy обслуживает оба имени с HTTPS-
сертификатом Certbot, сохраняя IP-сертификат для прямого доступа. Certbot
работает на хосте, так как контейнеры не имеют исходящего HTTPS-доступа. Core,
Node, PostgreSQL и metrics не публикуются. На текущем VPS уже
установлен Compose, настроен cloud-base firewall, а Compose публикует Caddy на
0.0.0.0:80/443.

Для IP TLS нужен Certbot 5.4+ и Let’s Encrypt shortlived. На сервере Certbot
5.10; сертификат staging был выпущен перед production, а текущий production
сертификат `201.50.112.5` действует шесть дней. Сертификатный таймер работает
каждые шесть часов; deploy hook вызывает `caddy reload --force`, не перезапуская
контейнер. Доменный production-сертификат `ghosttalk.tech` / `www.ghosttalk.tech`
действует до 6 марта 2027 года и продлевается тем же таймером. Успешный выпуск
требует доступности HTTP-01 на TCP 80.

Секреты и параметры Compose хранятся в `/etc/replika/beta.env` (0600), не в git.
Образы Node/Core собираются вне VPS, доставляются `docker save/load` и закрепляются
по image ID. На VPS применяется только `--no-build`; `MAX_MEETINGS=5`.

Проверки управления:

```bash
cd /opt/replika
docker compose -p replika-beta -f deploy/compose.yml -f deploy/beta/compose.yml \
  --env-file /etc/replika/beta.env ps
docker compose -p replika-beta -f deploy/compose.yml -f deploy/beta/compose.yml \
  --env-file /etc/replika/beta.env exec -T core \
  node /app/apps/core/dist/src/cli.js catalog sync config/catalog.beta-getapi.yaml
```

Выпуск сертификата вручную (требует root и Certbot 5.4+):

```bash
deploy/beta/certificate.sh staging --register-unsafely-without-email
deploy/beta/certificate.sh production --register-unsafely-without-email
deploy/beta/certificate.sh domain-staging --register-unsafely-without-email
deploy/beta/certificate.sh domain-production --register-unsafely-without-email
deploy/beta/certificate.sh renew
```

Регистрация ACME без email выбрана из-за отсутствия у владельца SMTP-адреса.
Она не настраивает доставку кодов входа: beta login остаётся закрыт до добавления
проверенного `SMTP_URL` и `MAIL_FROM` в `/etc/replika/beta.env`.

Linux beta-пакет собран как unsigned `Replika_0.1.13_beta_amd64.deb` и находится
в локальном build output. Собирать его повторно:

```bash
cd apps/desktop
cargo tauri build --config tauri.beta.conf.json --bundles deb
```

Не распространять локальный пакет: он ссылается на beta IP. Windows-сборка и
продуктовая приёмка Windows пока невозможны: текущий desktop runtime не реализует
необходимый захват аудио/скриншотов на Windows.

## 11. Offsite backups and alerts for beta

`deploy/beta/backup-remote.sh` uses restic over HTTPS to S3 or rest-server. Restore
is isolated and requires `BETA_RESTORE_DB_IMAGE` pinned by digest. Host and external
monitoring are separate modes of `deploy/beta/monitor.sh`; optional alert delivery
uses `BETA_ALERT_COMMAND`. Install the supplied systemd units only after configuring
`/etc/replika/beta-backup.env` and monitor environment files with restic credentials,
external disk paths/check configuration and an alert command.

The owner confirmed no offsite repository credentials and no alert recipient exist.
Therefore backup and monitor services are deliberately not enabled, and no real
remote backup restore or alert has been verified. Do not invite testers until those
gates are configured and the first remote restore succeeds.

Команды выполняются администратором на Linux-сервере из корня репозитория
(в примерах `/srv/ia`). Нужны Docker с Compose, Bash, OpenSSL, SSH, GNU tar/coreutils и flock (util-linux).
Локальная проверка контейнеров описана в [deploy/README.md](../deploy/README.md).
Боевые ключи, отправка платного звука и внешнее развёртывание не входят в локальные тесты.

## 1. Первое развёртывание

Подготовить машину в Европе, DNS A/AAAA домена `meet.example.org`, SMTP и ключи
провайдеров. Разрешить входящие 80/443 для Caddy; PostgreSQL, core и node не публиковать.
AAAA указывать только при рабочем IPv6 до сервера.

```bash
cd /srv/ia
cp deploy/.env.example deploy/.env
chmod 600 deploy/.env
install -d -m 700 /etc/ia
openssl genpkey -algorithm Ed25519 -out /etc/ia/jwt-private.pem
chown 1000:1000 /etc/ia/jwt-private.pem
chmod 400 /etc/ia/jwt-private.pem
```

В `deploy/.env` задать `DOMAIN=meet.example.org`, `NODE_ENV=production`,
`POSTGRES_PASSWORD` (случайный URL-safe пароль), случайный `NODE_SECRET`,
`JWT_PRIVATE_KEY=/run/keys/jwt-private.pem`, `SMTP_URL`, `MAIL_FROM`,
`SPEECH_PROVIDER=deepgram`, `DEEPGRAM_API_KEY`, `PROVIDER_OPENROUTER_URL` и
`PROVIDER_OPENROUTER_KEY`. `DEV_FIXED_CODE` оставить пустым, `DEBUG_TEXT=0`.
Значения ключей не добавлять в YAML, git и журналы. Вместо пути можно задать PEM
многострочным значением `JWT_PRIVATE_KEY` в `.env` в одинарных кавычках.

Для варианта с файлом создать `deploy/compose.local.yml` (сам ключ вне репозитория):

```yaml
services:
  core:
    volumes:
      - /etc/ia/jwt-private.pem:/run/keys/jwt-private.pem:ro
```

Для всех команд и скриптов использовать одинаковые файлы и project:

```bash
export IA_COMPOSE_FILE=/srv/ia/deploy/compose.yml:/srv/ia/deploy/compose.local.yml
export IA_COMPOSE_ENV=/srv/ia/deploy/.env
export IA_COMPOSE_PROJECT=ia
DC=(docker compose -p "$IA_COMPOSE_PROJECT" -f deploy/compose.yml -f deploy/compose.local.yml --env-file "$IA_COMPOSE_ENV")
"${DC[@]}" up -d --build --wait
deploy/admin.sh catalog sync config/catalog.yaml
deploy/admin.sh allow add tester@example.org
"${DC[@]}" ps
```

Переменные `IA_COMPOSE_*` повторить в новых административных сеансах и cron.
Без них скрипты используют `deploy/compose.yml` и `deploy/.env`.
`/healthz` проверяется внутри контейнеров; снаружи он и `/metrics` дают 404.
После загрузки каталога проверить настоящий вход по письму и встречу. Производственная
приёмка и проверка актуальности моделей — отдельная T39, локальные тесты её не заменяют.

## 2. Обновление

`deploy/admin.sh meetings active` должен вывести пустой список. Закрыть доступ новых
клиентов на время работ, остановить вход и узел, сделать копию, затем обновлять:

```bash
deploy/admin.sh meetings active
"${DC[@]}" stop proxy node
BACKUP_SSH=backup@backup.example.org:/srv/ia-backups deploy/backup.sh
# Получить согласованную версию исходников; затем:
"${DC[@]}" build
"${DC[@]}" up -d --wait db core
"${DC[@]}" up -d --wait node proxy
"${DC[@]}" ps
```

Не использовать `down -v`: он удаляет данные. При изменении каталога повторить
`catalog sync`. Если обновить узел во время встречи, аудио оборвётся и клиент
попытается переподключиться; узел восстанавливает доставленную в core историю.
Недоставленная очередь узла находится в памяти и при аварийном завершении теряется.
Обновление не должно намеренно рассчитывать на этот сценарий.

## 3. Добавление тестера и настройки

```bash
deploy/admin.sh allow add tester@example.org
# CLI читает файл ВНУТРИ контейнера, а не с хоста:
"${DC[@]}" cp ./tester-context.txt core:/tmp/tester-context.txt
deploy/admin.sh context set tester@example.org --file /tmp/tester-context.txt
"${DC[@]}" exec -T core rm /tmp/tester-context.txt
deploy/admin.sh context terms tester@example.org 'PostgreSQL,TypeScript'
deploy/admin.sh catalog list
deploy/admin.sh user set-model tester@example.org speech deepgram-nova-3
deploy/admin.sh user set-model tester@example.org text gpt-luna
deploy/admin.sh user set-model tester@example.org vision vision-gemini-flash
deploy/admin.sh user set tester@example.org language ru
deploy/admin.sh user set tester@example.org dual off
deploy/admin.sh user show tester@example.org
```

Выбирать ключи из загруженного каталога. Изменения моделей и контекста применяются
к новой встрече: уже идущая использует снимок. `allow remove <email>` убирает почту
из разрешённых; не удаляет историю. `code issue <email>` печатает одноразовый код —
не перенаправлять вывод в общий журнал.

## 4. Клиент на Linux

Патч находится в соседнем репозитории `../ghostgpt`. Нужны Node.js/npm, 7z, unzip,
curl и установщик GhostGPT 0.0.82. Сборка может загружать Electron и инструмент asar.

```bash
cd ../ghostgpt
OWN_GRPC=meet.example.org:443 OWN_SECURE=1 OWN_HTTP=https://meet.example.org \
  ./build.sh ./GhostGPT-0.0.82-x64.exe
./install-linux.sh
ghostgpt
```

`build.sh` создаёт `dist/ghostgpt-linux` и `dist/ghostgpt-windows`; он очищает свои
каталоги сборки. `install-linux.sh` устанавливает клиент в `~/.local/opt/ghostgpt`
без sudo. При другом `BUILD_DIR` установщик всё равно берёт `dist` рядом со скриптом.
Войти по email-коду, проверить звук обеих дорожек, автоответ, ручной запрос и скриншот.
Сетевой журнал должен подтвердить отсутствие обращений к сторонним адресам GhostGPT.

### 4.1 Проверочный CLI: вход в два запуска

Из корня репозитория с Node.js 24, npm-зависимостями и бандлом GhostGPT
(`GHOSTGPT_MAIN_JS`, см. [deploy/README.md](../deploy/README.md)) после разрешения
внешней проверки запросить письмо отдельным запуском. `DOMAIN`, `EMAIL`, `WAV`
задаёт оператор. После получения письма второй запуск только подтверждает код:

```bash
node --conditions=development --import tsx tools/testclient/src/main.ts \
  --addr "$DOMAIN:443" --secure --email "$EMAIL" --request-code
# Дождаться письма; код вводится скрыто с терминала, не вставляется в команду.
(
  set +x
  unset LOGIN_CODE
  trap 'unset LOGIN_CODE' EXIT
  IFS= read -r -s -p 'Код из письма: ' LOGIN_CODE </dev/tty || exit 1
  printf '\n' >/dev/tty
  printf '%s\n' "$LOGIN_CODE" | node --conditions=development --import tsx tools/testclient/src/main.ts \
    --addr "$DOMAIN:443" --secure --email "$EMAIL" --code-stdin --them "$WAV"
)
```

Переменная не экспортируется; subshell/trap очищают её, xtrace отключён до ввода.
Не включать запись терминала/общие журналы с кодом. При частной CA добавить
`--ca <file>` вместе с `--secure` **к обоим** запускам. Request-only не читает WAV
и не создаёт встречу. `--code-stdin` читает non-TTY pipe до EOF: одна непустая строка
(LF/CRLF допустимы), максимум 128 bytes, ожидание не более 60 секунд. Интерактивный
TTY, пустой/лишний/слишком большой ввод отклоняются. Автоповтора start/confirm нет;
ошибка аргументов даёт exit 2, ошибка ввода/входа/сценария — exit 1.
Соблюдать лимит писем (не чаще раза в минуту) и срок кода; на каждый новый вход
нужен новый код. Старый `--code <code>` делает start+confirm и остаётся только для
fixed-code nonproduction-стендов. Production `DEV_FIXED_CODE` не включать.
Эта схема и локальные fake-тесты не подтверждают доставку настоящего SMTP-письма;
внешние проверки и статус приёмки остаются в [протоколе T39](reports/part1-acceptance.md).

### 4.2 Отдельная проверка лимита speech: live60

`tools/load/src/live60-main.ts` предназначен для T39 B, а прежний `tools/load/src/main.ts`
остаётся fake-нагрузчиком T36. Live60 требует отдельного разрешения платного звука.
Использовать изолированный узел без других встреч: `SPEECH_PROVIDER=deepgram`,
`MAX_MEETINGS` не ниже 30, действительная speech-модель в снимках пользователей.
`DEV_FIXED_CODE` в production не включать. Автоответ в создаваемых встречах выключен;
фоновый probe узла независим от harness — на этом стенде text/vision-каталог должен
использовать fake-провайдеры, если текстовые платные запросы не разрешены.

Подготовить allow-list `load1…load30@test.local` и две записи настоящей речи (`THEM_WAV`,
`ME_WAV`): WAV PCM16, mono, 16000 Hz, непустые, не цифровая тишина. Записи циклически
воспроизводятся в реальном времени. Harness не проверяет смысл записи: ненулевой PCM
сам по себе не доказывает наличие речи. Ключи speech остаются только на узле.
`METRICS_URL` — полный URL `/metrics` узла (например, `http://127.0.0.1:18081/metrics`) либо защищённый туннель, соответствующий тому же
узлу, что и `DOMAIN`; `/metrics` наружу не открывать. Указать путь отчёта в `LIVE60_REPORT`.

Следующий пример выполняется администратором на стенде с настроенными `IA_COMPOSE_*`
и бандлом GhostGPT. Он выдаёт **индивидуальные** одноразовые коды административным CLI,
не отправляет SMTP и не подтверждает доставку писем. Все 30 пользователей должны быть
заранее разрешены; коды выдаются непосредственно перед прогоном, срок действия — 10 минут.
Не запускать этот блок при записи терминала/команд отладчиком. Коды не передаются в argv,
env или файлы; JSON собирается в неэкспортируемой переменной до запуска stdin-таймаута.

```bash
(
  set +x
  set -euo pipefail
  unset LIVE60_CREDENTIALS
  trap 'unset LIVE60_CREDENTIALS' EXIT
  LIVE60_CREDENTIALS=$(python3 - <<'PYCODE'
import json
import re
import subprocess
import sys

credentials = []
try:
    for number in range(1, 31):
        email = f"load{number}@test.local"
        result = subprocess.run(
            ["deploy/admin.sh", "code", "issue", email],
            capture_output=True, text=True, check=True, timeout=15,
        )
        code = result.stdout.strip()
        if not re.fullmatch(r"[0-9]{6}", code):
            raise ValueError()
        credentials.append({"email": email, "code": code})
except Exception:
    print("Не удалось подготовить индивидуальные коды", file=sys.stderr)
    sys.exit(1)
print(json.dumps(credentials))
PYCODE
  )
  printf '%s' "$LIVE60_CREDENTIALS" | \
    node --conditions=development --import tsx tools/load/src/live60-main.ts \
      --addr "$DOMAIN:443" --secure --metrics "$METRICS_URL" \
      --them "$THEM_WAV" --me "$ME_WAV" --out "$LIVE60_REPORT"
)
```

При частной CA добавить `--ca <file>` вместе с `--secure`. CA относится к gRPC;
HTTPS метрик должен быть доверенным отдельно (либо использовать HTTP через защищённый
туннель). Можно подготовить индивидуальные коды через письма и передать аналогичный
JSON `[{"email": "…", "code": "…"}, …]` по non-TTY stdin; ровно 30 уникальных адресов,
до 64 KiB, EOF за 60 секунд. Содержимое JSON не включать в команды/историю или отчёт.
Harness только подтверждает коды, не делает повторного запроса письма.

Перед запуском требуется ноль встреч/дорожек/открытых speech-соединений. После старта
аудио harness ждёт все 60 handshake не более 30 секунд и измеряет отдельное окно 120
секунд. Подготовка и завершение добавляют время/расход сверх этих двух минут.
`/metrics.speechConnections` содержит provider, active, opened, closed, failed и
cumulative audioBytesSent. Open считается только после WebSocket handshake. Счётчики
закрытий/ошибок обнаруживают обрыв с переподключением между опросами, даже если active
успел вернуться к 60. Ошибки handshake, сброс счётчиков, лишние соединения, недоступные
метрики и обрывы не должны давать PASS. Fake-provider этим CLI не принимается.

JSON-отчёт содержит численные замеры и порядковые номера участников, но не email,
коды, токены или расшифровки. Успех — server-side свидетельство 60 открытых Deepgram
WebSocket в окне измерений, **не независимая телеметрия аккаунта провайдера** и не
проверка качества распознавания. Для внешней приёмки приложить дату/версию узла,
подтверждение выбранного provider/model, наблюдения и расход со стороны провайдера.
Локальные mock/WS-тесты не закрывают T39; итог фиксируется в протоколе приёмки.

## 5. Клиент на Windows

Установить штатный GhostGPT **0.0.82**. Перенести на Windows всю папку
`../ghostgpt/dist/ghostgpt-windows` из той же сборки с `OWN_*`: `app.asar`,
`version.txt`, `install-windows.ps1`. В PowerShell из этой папки:

```powershell
powershell -ExecutionPolicy Bypass -File .\install-windows.ps1
# Если папка приложения не определилась:
powershell -ExecutionPolicy Bypass -File .\install-windows.ps1 -Path 'C:\путь\к\GhostGPT'
# Откат к сохранённому app.asar.orig:
powershell -ExecutionPolicy Bypass -File .\install-windows.ps1 -Restore
```

Скрипт закрывает клиент, сверяет версии, сохраняет оригинал и запускает приложение.
После обновления штатного клиента нужна новая соответствующая сборка патча.
Работоспособность на настоящей Windows проверяется в T39, а не Linux-тестами.

## 6. Адрес узла заблокирован

При переносе сервера обновить A/AAAA того же домена, дождаться истечения DNS TTL;
TLS-сертификат должен соответствовать прежнему имени. Клиент пересобирать не нужно,
если домен и порт не изменились. Не удалять старый сервер до переноса базы, файлов и
проверки нового. Смена домена требует новой сборки с изменёнными `OWN_*`.

Запасной вариант — отдельный TCP-ретранслятор: DNS указывает на него, а TLS по-прежнему
завершает Caddy исходного сервера. На чистой Debian/Ubuntu-машине установить HAProxy
и сохранить следующий конфиг как `/etc/haproxy/haproxy.cfg` (заменить `ORIGIN_IP` на
реальный доступный IP исходного сервера; не использовать домен, уже указывающий на relay):

```text
global
    daemon
    user haproxy
    group haproxy
defaults
    mode tcp
    timeout connect 10s
    timeout client 1h
    timeout server 1h
frontend https_in
    bind :443
    default_backend origin_https
backend origin_https
    server origin ORIGIN_IP:443
frontend http_in
    bind :80
    default_backend origin_http
backend origin_http
    server origin ORIGIN_IP:80
```

```bash
apt-get update && apt-get install -y haproxy
haproxy -c -f /etc/haproxy/haproxy.cfg
systemctl enable --now haproxy
systemctl reload haproxy
```

Разрешить 80/443 на relay и соединения relay → origin. Переслать и HTTP 80 для
проверки сертификатов. Проверить клиента из РФ без VPN, особенно длинный поток;
сам факт работающего relay не заменяет эту проверку.

## 7. Резервные копии и восстановление

`backup.sh` сохраняет датированный `ia-backup-*.tar.gz` в `data/backups` (переопределение
`BACKUP_DIR`) и отправляет его по `BACKUP_SSH=host:/absolute/path`. Для локальной
проверки доступен `BACKUP_SSH=local:/tmp/ia-backups`. На обеих сторонах остаётся
14 последних копий этого семейства; чужие файлы не удаляются. Любой сбой даёт ненулевой
код выхода. Для SSH заранее настроить ключ, известный ключ хоста и права на каталог;
проверять SSH вне cron без отключения проверки host key. SSH-адрес имеет вид
`user@host:/absolute/path`: имя/хост из букв, цифр, `_`, `.`, `@`, `-`,
путь из букв, цифр, `_`, `.`, `/`, `-`; пробелы и IPv6-литералы не поддерживаются.

Архив содержит `database.dump` (сжатый custom-format pg_dump), `files.tar.gz`,
`counts.tsv` (число строк users/meetings/meeting_events из восстановленного дампа) и
`SHA256SUMS`. Архив содержит приватные данные встреч: хранить с ограниченным доступом.
Это не копия `.env`, ключа JWT или настроек DNS/SMTP: их хранить отдельно защищённым способом.
Для согласованной пары БД/файлы делать копию без новых загрузок: после завершения встреч
остановить proxy/node, core и db оставить работающими. Онлайн-дамп согласован внутри БД,
но файловая система и БД не образуют общей транзакции.

Пример задания `/etc/cron.d/ia-backup` (адаптировать путь и получателя):

```cron
IA_COMPOSE_FILE=/srv/ia/deploy/compose.yml:/srv/ia/deploy/compose.local.yml
IA_COMPOSE_ENV=/srv/ia/deploy/.env
IA_COMPOSE_PROJECT=ia
BACKUP_SSH=backup@backup.example.org:/srv/ia-backups
15 3 * * * root cd /srv/ia && deploy/backup.sh >> /var/log/ia-backup.log 2>&1
```

Cron выполняет онлайн-копию; окно без загрузок согласовать отдельно. Контролировать
ненулевые коды и наличие свежего архива на приёмнике. Проверить первую и затем
периодически проверять новые копии:

```bash
deploy/restore-check.sh /path/to/ia-backup-DATE.tar.gz
```

Проверка создаёт временную БД, восстанавливает дамп, сверяет записанные количества и
удаляет временную БД. Рабочую БД не перезаписывает. И создание копии, и проверка требуют места под
временную восстановленную БД; предусмотреть запас диска. Контрольные суммы проверяют повреждение,
но не подлинность архива; использовать копии из доверенного хранилища.

### Полное восстановление (заменяет текущие данные)

Сначала сохранить текущую копию и завершить встречи. Убедиться, что выбран правильный
Compose project и архив. Проверить его `restore-check.sh`. Затем в том же сеансе:

```bash
(
set -euo pipefail
archive=/path/to/ia-backup-DATE.tar.gz
deploy/restore-check.sh "$archive"
restore_dir=$(mktemp -d)
chmod 700 "$restore_dir"
tar -xzf "$archive" -C "$restore_dir"
(cd "$restore_dir" && sha256sum -c SHA256SUMS)
"${DC[@]}" stop proxy node core
"${DC[@]}" exec -T db pg_restore -U ia -d ia --clean --if-exists --exit-on-error < "$restore_dir/database.dump"
"${DC[@]}" run --rm --no-deps -T --entrypoint sh core -ec \
  'find "$FILES_DIR" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +; tar -xzf - -C "$FILES_DIR"' \
  < "$restore_dir/files.tar.gz"
"${DC[@]}" up -d --wait core node proxy
rm -rf -- "$restore_dir"
)
```

Восстанавливать дамп PostgreSQL 16 совместимыми инструментами. Блок выполняется в fail-fast subshell: при сбое восстановления последующие
шаги, включая запуск входа, не выполняются. Не открывать вход до исправления;
временный каталог при ошибке остаётся для диагностики. Проверить вход, ленту встречи и чтение сохранённых
скриншотов; копию хранить до завершения проверки.

## 8. Жалобы на скорость

```bash
deploy/admin.sh latency report --days 1
# Для отдельного опыта задать записанные UTC-границы, например:
EXP_FROM=2026-11-17T10:00:00Z
EXP_TO=2026-11-17T10:10:00Z
deploy/admin.sh latency report --from "$EXP_FROM" --to "$EXP_TO"
deploy/admin.sh meetings active
deploy/admin.sh meetings show <meeting-id>
"${DC[@]}" exec -T node node -e \
  "fetch('http://127.0.0.1:8080/metrics').then(r=>r.json()).then(m=>console.log(JSON.stringify(m)))"
```

Отчёт показывает p50/p90 по модели и шагам, p95 добавки узла и долю отменённых подготовок.
Без параметров период равен 7 дням; `--days` несовместим с парой `--from`/`--to`.
Обе UTC-границы обязательны, с окончанием `Z` и необязательной дробной частью секунды
из 1–3 цифр; начало строго раньше конца. Обе границы **включены**. Для сравнения
таймеров/dual записывать отдельное окно на каждый опыт, оставлять промежуток между
окнами и исключать посторонние встречи: фильтр общий для всех моделей/пользователей.
Заканчивать окно после завершения ответов и доставки событий в core, иначе поздние
ответы не войдут. Шаги в CLI — накопительные отметки от `speechEnd`, не отдельные
длительности; вычитать агрегированные p50/p90 для расчёта долей нельзя.
Сопоставить задержку распознавания/паузы, решения, первого токена, подтверждения и
доставки клиенту; не менять сразу несколько параметров. Проверить очередь outbox,
event-loop delay, потери аудио и память. Вывод `meetings show` содержит тексты встречи —
просматривать адресно, не отправлять в общие журналы. `DEBUG_TEXT` в production выключен.
Измерения на настоящих провайдерах платные и выполняются только с разрешения.

## 9. Ключи провайдеров

Deepgram читает только узел из `DEEPGRAM_API_KEY`; агрегатор — из
`PROVIDER_OPENROUTER_URL`/`PROVIDER_OPENROUTER_KEY` в `deploy/.env`. Для другого имени
провайдера нужны соответствующие `PROVIDER_<NAME>_URL/KEY` и явная передача этих
переменных в сервис node через Compose override. Core к провайдерам не обращается.

Для смены ключа дождаться пустого `meetings active`, изменить `.env`, затем
`"${DC[@]}" up -d --wait --force-recreate node`. Обычный `restart` не перечитывает
окружение. Проверить новую встречу, затем отозвать старый ключ у провайдера.
`NODE_SECRET` менять согласованно у core и node. Замена JWT-ключа прекращает проверку
старых токенов после обновления кэша ключей: потребуется повторный вход. Не менять его
как часть обычной ротации ключей провайдеров.
