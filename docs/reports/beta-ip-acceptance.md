# Закрытая beta по IP — отчёт приёмки

Дата: 06.12.2026. Статус: **NOT READY FOR INVITATIONS**.

## Выполнено

- VPS `201.50.112.5`, Ubuntu x86_64: SSH по ключу; firewall принимает SSH и beta TCP 80/443. Остальные backend порты не опубликованы.
- Caddy, Node, Core и PostgreSQL 16/pgvector запущены из локально собранных/закреплённых образов; Compose healthchecks всех четырёх контейнеров прошли.
- `MAX_MEETINGS=5`, `SPEECH_PROVIDER=fake`, `DEBUG_TEXT=0`. Каталог синхронизирован: 11 моделей включено.
- Certbot 5.10: staging issuance и production issuance для IP прошли. В SAN сертификата указан `IP Address:201.50.112.5`; срок действия до 12.12.2026. systemd renewal timer включён.
- С внешнего клиента системное хранилище CA проверяет TLS без отключения проверки: `/api/v1/audio/capabilities` → HTTP 200, TLS verify result 0; `/metrics` и `/` → 404 с TLS verify result 0.
- Локальные проверки конфигурации: `deploy/test/beta-edge.sh` и `deploy/test/beta-caddy.sh`.
- Linux beta-пакет: `apps/desktop/target/beta-linux.l7EtZv/Replika_0.1.13_beta_amd64.deb`, SHA-256 `077ef56b0503a11278856cea4fab511a8faa5ea0c3d793fd8442e3c964263128`. Пакет unsigned; живой вход/встреча им не проверялись.

## Не выполнено / блокирует приглашения

- SMTP и подтверждённый sender отсутствуют: настоящая доставка кода и контрольный login не проверены. Открытый список допуска не настраивался.
- Нет внешнего restic-репозитория/credentials: ежедневная удалённая копия и реальное восстановление не выполнялись. Таймер backup не включён.
- Нет канала/получателя оповещений и внешнего probe host: алерты и доступность из РФ не проверены. Мониторинг не включён.
- Длительный двусторонний gRPC через публичный адрес и оба audio lane не проверялись живым клиентом.
- Плановый 5-встречный 30-минутный fake load acceptance не выполнен.
- Windows beta acceptance не выполнена; текущий desktop runtime не поддерживает требуемый захват аудио/скриншотов на Windows.
- Полный `npm test` дал 1100 passed, 4 failed, 6 skipped. Ошибки/таймауты были в `tools/load/test/smoke.test.ts`, `apps/node/test/compat/meeting.test.ts`, `apps/core/test/cli.test.ts`, `apps/review-worker/test/main.test.ts`; причина не установлена. `npm run typecheck` прошёл.
- Offline suite `deploy/test/beta-ops.sh` прошла после исправлений; она проверяет fail-closed конфигурацию, files/manifest, nanos timestamps, TERM, digest, retention, изолированное восстановление, alarm thresholds и отказ при несовпадении файлов. Реальные Restic/S3/SSH restore и доставка оповещений не проверялись.

До закрытия блокеров не приглашать тестеров. При обновлении сначала проверить `meetings active`, сделать предрелизную offsite-копию и сохранить предыдущие образы.
