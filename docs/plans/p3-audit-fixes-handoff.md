# Handoff: Исправление находок аудита и деплой Фазы P3

## Контекст
- **Репозиторий:** `/home/vladislav/Рабочий_стол/final` (ветка `part1`, рабочее дерево содержит незакоммиченные изменения Фаз P0–P3).
- **VPS:** `root@201.50.112.5` (`ghosttalk.tech`), SSH-ключ `~/.ssh/replika-vps-ed25519`.
- **Уже задеплоено на VPS:** P0, P1, P2 (`CircuitBreaker`, `/api/public/desktop/latest`, дифференцированный rate-limit, защита `/downloads/*`, cookie-баннер), `replika-health-alert.timer`, `replika-telegram-bot.service`, TCP BBR + `fq` + 4 МБ буферы.
- **Готово локально (НЕ задеплоено на VPS):**
  - **Фаза P3:**
    - Очистка технического мусора старше `RETENTION_DAYS=3` дней (`apps/core/src/jobs.ts`, `apps/core/src/config.ts`, `apps/core/src/main.ts`, `apps/core/test/retention.test.ts`). Пользовательские файлы и история собеседований не затрагиваются.
    - Декомпозиция `apps/core/src/site-page.ts` → `site-page-{html,css,js}.ts` и `apps/core/src/evidence-review-jobs.ts` → `evidence-review-{types,chunks}.ts`.
    - Дедупликация заголовков в `deploy/beta/Caddyfile` (`>X-Content-Type-Options`, `>Referrer-Policy`).
    - Обновлены `.gitignore`, `deploy/beta/env.example`, `PROJECT_STATUS.md`.

---

## Задачи к выполнению (находки независимого аудита)

### High (обязательно исправить до деплоя)

1. **Symlink traversal в `/downloads/:file`** — `apps/core/src/downloads.ts` (строки ~110–123)
   - **Проблема:** `fs.stat(target)` следует по символическим ссылкам; если в `downloadsDir` окажется symlink наружу, файл будет отдан.
   - **Исправление:** заменить на `fs.lstat(target)` и возвращать `404` при `stat.isSymbolicLink() || !stat.isFile()`, плюс дополнительно сверять `await fs.realpath(target)` с `await fs.realpath(resolvedRoot) + path.sep`.
   - **Тест:** добавить в `apps/core/test/downloads.test.ts` кейс с symlink на файл вне `downloadsDir` → ожидаем `404`.

2. **Вечная блокировка (`half-open` deadlock) в `CircuitBreaker` при досрочном выходе из генератора** — `apps/node/src/providers/circuit-breaker.ts` (строки ~76–78, 147–172)
   - **Проблема:** в `wrapTextProviderWithCircuitBreaker` внутри `async *stream(req)` нет блока `finally`. Если потребитель прерывает `for await` досрочно (`break` / `return` при `supersede` или `cut`), `recordSuccess`/`recordFailure`/`releaseProbe` не вызываются, и `probeInFlight` остаётся `true` навсегда до рестарта `apps/node`.
   - **Исправление:** добавить `let settled = false;`, проставлять `settled = true` перед `recordSuccess`/`recordFailure`/`releaseProbe`, и добавить `finally { if (!settled) breaker.releaseProbe(key); }`.
   - **Тест:** добавить в `apps/node/test/circuit-breaker.test.ts` кейс, где в состоянии `half-open` потребитель делает `break` после первого события → следующий вызов `canAttempt(key)` не должен блокироваться навсегда.

### Medium (обязательно исправить до деплоя)

3. **Неверные ключи Core-метрик в Telegram-боте** — `deploy/beta/telegram-status-bot.py` (строки ~305–314)
   - **Проблема:** `format_metrics()` читает `http['2xx']`, `dbPool['totalCount']`, `cm['memory']`, тогда как `apps/core/src/metrics.ts` отдаёт `http.status2xx`, `http.status4xx`, `http.status429`, `http.status5xx`, `dbPool.total`, `dbPool.idle`, `dbPool.waiting`, а `rssMb` / `heapUsedMb` лежат на верхнем уровне `cm`. В итоге `/metrics` в Telegram показывает нули по Core.
   - **Исправление:** привести ключи в `format_metrics()` к фактической схеме `apps/core/src/metrics.ts` и обновить тест `deploy/test/telegram-status-bot.sh` с реальным JSON-ответом `/internal/metrics`.

4. **Утечка `NODE_SECRET` в аргументы командной строки `docker exec`** — `deploy/beta/telegram-status-bot.py` (строки ~81–86, 197)
   - **Проблема:** `fetch_container_json` передаёт `"-e", f"_HDR={header_json}"` в аргументах `docker exec`, из-за чего `NODE_SECRET` виден в `ps` / `/proc/<pid>/cmdline` на хосте.
   - **Исправление:** передавать `"-e", "_HDR"` без `=value` и прокидывать `_HDR` через `env={**os.environ, "_HDR": header_json}` в `subprocess.run` (либо передавать заголовки через `stdin`). Добавить проверку в `deploy/test/telegram-status-bot.sh`, что секрет не попадает в argv.

5. **Хрупкий парсинг `X-Forwarded-For` в `resolveClientIp`** — `apps/core/src/rate-limit.ts` (строки ~155–163)
   - **Проблема:** `raw?.split(',')[0]?.trim()` берёт самый левый IP. С текущим Caddy 2 (без `trusted_proxies`) это не эксплуатируется, но при появлении балансировщика/CDN позволит подделывать IP.
   - **Исправление:** брать крайний правый непустой IP из `X-Forwarded-For` (`parts[parts.length - 1]`) — это IP, добавленный ближайшим доверенным edge-прокси — и обновить тест в `apps/core/test/rate-limit.test.ts`.

### Low (желательно исправить заодно)

6. **Гонка между `operate()` и `schedule_sidecar_restart()`** — `apps/desktop/src/main.rs` (строки ~524–550)
   - Перед `inner.runtime = Some(rt)` проверить `if inner.runtime.is_some()` (если `operate()` уже поднял новый sidecar, остановить лишний `rt` и не перезаписывать рабочий).
7. **Убрать лишний mount и добавить `security_headers` на API:**
   - В `deploy/beta/compose.yml` (строки ~48–53) убрать неиспользуемый mount `BETA_DOWNLOADS_DIR:/var/www/downloads:ro` у `proxy` (теперь `/downloads/*` отдаёт `core`), предварительно убедившись, что `deploy/test/beta-edge.sh` обновлён соответственно.
   - В `deploy/beta/Caddyfile` (строки ~30–35) добавить `import security_headers` для `/desktop/v1/*` и `/api/v1/*` (не трогая `@grpc`).

---

## Чеклист верификации и деплоя

1. **Локальная верификация (до деплоя):**
   ```bash
   npx tsc -p apps/desktop/frontend/tsconfig.json --noEmit
   npm run typecheck && npm run build
   npx vitest run \
     apps/core/test/retention.test.ts \
     apps/core/test/rate-limit.test.ts \
     apps/core/test/downloads.test.ts \
     apps/core/test/desktop-latest.test.ts \
     apps/core/test/metrics.test.ts \
     apps/core/test/db.test.ts \
     apps/node/test/circuit-breaker.test.ts \
     apps/node/test/metrics.test.ts \
     apps/review-worker/test/
   bash deploy/test/beta-edge.sh
   bash deploy/test/health-alert.sh
   bash deploy/test/telegram-status-bot.sh
   git diff --check
   ```
2. **Деплой на VPS (требует подтверждения пользователя или явного указания в промпте):**
   - `bash deploy/beta/deploy-remote.sh all`
   - Скопировать обновлённый `deploy/beta/telegram-status-bot.py` на VPS (`/opt/replika/deploy/beta/telegram-status-bot.py`) и перезапустить `systemctl restart replika-telegram-bot.service`.
   - Перезагрузить Caddy: `docker exec replika-beta-proxy-1 caddy reload --force --config /etc/caddy/Caddyfile --adapter caddyfile`.
   - Удалить старый остановленный контейнер `ecstatic_snyder` на VPS (`docker rm ecstatic_snyder`).
   - Проверить `fq` на `eth0` и `bbr` внутри `replika-beta-{proxy,core,node}-1`.
3. **Живые smoke-тесты после деплоя:**
   - `curl -sSI https://ghosttalk.tech/ | grep -iE 'x-content-type-options|referrer-policy'` — убедиться, что оба заголовка встречаются **ровно по 1 разу**.
   - `curl -sSI https://ghosttalk.tech/downloads/GhostTalk_0.1.15_amd64.deb` — `200`, `Content-Length`, один `X-Content-Type-Options`.
   - `curl -sS https://ghosttalk.tech/api/public/desktop/latest` — `200`, валидный JSON.
   - `DRY_RUN=1 /opt/replika/deploy/beta/health-alert.sh` — код `0`.
   - Проверить `systemctl is-active replika-telegram-bot.service` и отсутствие ошибок в `journalctl -u replika-telegram-bot.service -n 20`.

## Ограничения (`AGENTS.md`)
- Не коммитить, не пушить и не запускать платные live-провайдеры без явного разрешения.
- Сохранять все несвязанные локальные файлы (`.agents/`, `docs/reports/FINAL-01-desktop-acceptance.md`, `reports/`, `research_notes/`, `scripts/`).
- Не логировать транскрипты, контексты, промпты, ответы, изображения, токены или секреты.
