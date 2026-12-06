#!/usr/bin/env bash
# Local acceptance of the beta automation; no Docker daemon, network, or real secrets.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
beta=$root/deploy/beta
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export TMPDIR=$work/tmp
mkdir "$work/bin" "$TMPDIR" "$work/core-files"
printf 'fixture\n' > "$work/core-files/note.txt"
printf 'not in the database snapshot\n' > "$work/core-files/not-registered.txt"
export PATH="$work/bin:$PATH"
export MOCK_WORK="$work"
export RESTIC_REPOSITORY='s3:https://offsite.invalid/bucket'
export RESTIC_PASSWORD='fixture-password'
export IA_COMPOSE_FILE="$root/deploy/compose.yml"
export IA_COMPOSE_ENV="$root/deploy/test/stack.env"
export IA_COMPOSE_PROJECT=beta-ops-test
export BETA_ALERT_COMMAND="$work/bin/alert"
export BETA_MONITOR_DISK_PATHS="$work"
export BETA_RESTORE_DB_IMAGE='pgvector/pgvector@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

cat > "$work/bin/docker" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
args=" $* "
case "$args" in
  *' up '*)
    compose_file=$3
    grep -q 'internal: true' "$compose_file"
    ! grep -q 'ports:' "$compose_file"
    [[ ${BETA_RESTORE_PG_PASSWORD:-} =~ ^[0-9a-f]{64}$ ]]
    grep -Fxq "    image: $BETA_RESTORE_DB_IMAGE" "$compose_file"
    printf 'up\n' >> "$MOCK_WORK/docker-log"
    if [[ ${MOCK_TERM_RESTORE:-0} == 1 ]]; then kill -TERM "$PPID"; fi
    ;;
  *' down '*) [[ "$args" == *' --volumes '* ]]; printf 'down\n' >> "$MOCK_WORK/docker-log" ;;
  *' pg_dump '*) printf 'db fixture' ;;
  *' pg_restore '*)
    cat | cmp - <(printf 'db fixture')
    [[ ${MOCK_FAIL_RESTORE:-0} == 0 ]]
    if [[ ${MOCK_BLOCK_DB_RESTORE:-0} == 1 ]]; then touch "$MOCK_WORK/db-restore-blocked"; exec sleep 5; fi
    ;;
  *' createdb '*|*' dropdb '*) ;;
  *'select key, size from files'*)
    printf 'note.txt\t8\n'
    if [[ ${MOCK_FILE_REFERENCE:-0} == 1 ]]; then printf 'missing/file.png\t12\n'; fi
    ;;
  *' psql '*) printf 'meetings\t0\nmeeting_events\t0\nusers\t0\n' ;;
  *' exec -T core '*) tar -czf - -C "$MOCK_WORK/core-files" . ;;
  *) exit 99 ;;
esac
MOCK
cat > "$work/bin/restic" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  backup)
    [[ " $* " == *' --stdin --stdin-filename backup.tar.gz '* ]]
    cat > "$MOCK_WORK/offsite"
    if [[ ${MOCK_BLOCK_UPLOAD:-0} == 1 ]]; then touch "$MOCK_WORK/upload-blocked"; exec sleep 5; fi
    if [[ ${MOCK_TERM_UPLOAD:-0} == 1 ]]; then kill -TERM "$PPID"; fi
    if [[ ${MOCK_FAIL_UPLOAD:-0} != 0 ]]; then
      printf '%s\n' "$RESTIC_PASSWORD" >&2
      exit 1
    fi
    ;;
  forget)
    [[ " $* " == *' --host replika-beta --tag replika-beta --path /backup.tar.gz --keep-last 14 '* ]]
    [[ ${MOCK_FAIL_RETENTION:-0} == 0 ]]
    ;;
  snapshots)
    if [[ ${MOCK_SNAPSHOT_MUST_NOT_RUN:-0} == 1 ]]; then touch "$MOCK_WORK/unexpected-list"; fi
    [[ " $* " == *' --host replika-beta --tag replika-beta '* ]]
    [[ ${MOCK_FAIL_LIST:-0} == 0 ]]
    if [[ ${MOCK_NO_SNAPSHOTS:-0} == 1 ]]; then printf '[]\n'; exit; fi
    stamp=$(date -u --date="${MOCK_AGE:-0} hours ago" +%Y-%m-%dT%H:%M:%S.123456789+00:00)
    id=$(printf '%064x' 1)
    older_id=$(printf '%064x' 2)
    printf '[{"time":"%s","id":"%s"},{"time":"2000-01-01T00:00:00.1234Z","id":"%s"}]' "$stamp" "$id" "$older_id"
    ;;
  dump)
    [[ $2 == "$(printf '%064x' 1)" && $3 == /backup.tar.gz ]]
    if [[ ${MOCK_BLOCK_DUMP:-0} == 1 ]]; then touch "$MOCK_WORK/dump-blocked"; exec sleep 5; fi
    cat "$MOCK_WORK/offsite"
    ;;
  *) exit 98 ;;
esac
MOCK
cat > "$work/bin/df" <<'MOCK'
#!/usr/bin/env bash
[[ $1 == --output=pcent && $2 == -- ]]
printf 'Use%%\n %s%%\n' "${MOCK_DISK:-80}"
MOCK
cat > "$work/bin/curl" <<'MOCK'
#!/usr/bin/env bash
[[ "$*" == *'https://201.50.112.5/api/v1/audio/capabilities' && "$*" != *'--insecure'* && $1 == -q ]] || exit 1
printf '%s' "${MOCK_HTTP:-200}"
MOCK
cat > "$work/bin/openssl" <<'MOCK'
#!/usr/bin/env bash
case "$1" in
  rand) exec /usr/bin/openssl "$@" ;;
  s_client)
    [[ " $* " == *' -verify_return_error '* && " $* " == *' -verify_ip 201.50.112.5 '* ]] || exit 1
    printf 'fixture certificate'
    exit "${MOCK_TLS_EXIT:-0}"
    ;;
  x509)
    if [[ $2 == -outform ]]; then cat; exit; fi
    [[ " $* " == *' -checkend 172800 '* ]] || exit 1
    cat >/dev/null
    exit "${MOCK_EXPIRY_EXIT:-0}"
    ;;
esac
MOCK
cat > "$work/bin/alert" <<'MOCK'
#!/usr/bin/env bash
printf '%s\n' "$1" >> "$MOCK_WORK/alerts"
MOCK
chmod +x "$work/bin/"*

fails() {
  if "$@" > "$work/output" 2>&1; then
    printf 'Unexpected success: %s\n' "$*" >&2
    exit 1
  fi
}

fails env RESTIC_REPOSITORY=/tmp/local "$beta/backup-remote.sh"
test ! -e "$work/offsite"
fails env RESTIC_PASSWORD= "$beta/backup-remote.sh"
test ! -e "$work/offsite"
fails env IA_COMPOSE_PROJECT= "$beta/backup-remote.sh"
test ! -e "$work/offsite"
"$beta/backup-remote.sh"
test "$(tar -xOzf "$work/offsite" files.tar.gz | tar -xOzf - ./note.txt)" = fixture
! tar -tzf <(tar -xOzf "$work/offsite" files.tar.gz) | grep -q not-registered.txt
test -z "$(ls -A "$TMPDIR")"
fails env MOCK_FILE_REFERENCE=1 "$beta/backup-remote.sh"
test -z "$(ls -A "$TMPDIR")"
fails env MOCK_FAIL_RETENTION=1 "$beta/backup-remote.sh"
test -z "$(ls -A "$TMPDIR")"
fails env MOCK_TERM_UPLOAD=1 "$beta/backup-remote.sh"
test -z "$(ls -A "$TMPDIR")"
MOCK_BLOCK_UPLOAD=1 "$beta/backup-remote.sh" > "$work/blocked-upload.log" 2>&1 &
blocked_pid=$!
for _ in {1..100}; do [[ -e $work/upload-blocked ]] && break; sleep 0.05; done
test -e "$work/upload-blocked"
kill -TERM "$blocked_pid"
 (sleep 2; kill -KILL "$blocked_pid" 2>/dev/null || true) & watchdog_pid=$!
if wait "$blocked_pid"; then echo 'Blocked upload ignored TERM' >&2; exit 1; fi
kill "$watchdog_pid" 2>/dev/null || true; wait "$watchdog_pid" 2>/dev/null || true
test -z "$(ls -A "$TMPDIR")"
fails env MOCK_FAIL_UPLOAD=1 "$beta/backup-remote.sh"
! grep -qF "$RESTIC_PASSWORD" "$work/output"
test -z "$(ls -A "$TMPDIR")"
"$beta/restore-remote.sh"
cmp "$work/docker-log" <(printf 'up\ndown\n')
test -z "$(ls -A "$TMPDIR")"
fails env MOCK_FAIL_RESTORE=1 "$beta/restore-remote.sh"
cmp "$work/docker-log" <(printf 'up\ndown\nup\ndown\n')
test -z "$(ls -A "$TMPDIR")"
fails env MOCK_NO_SNAPSHOTS=1 "$beta/restore-remote.sh"
cmp "$work/docker-log" <(printf 'up\ndown\nup\ndown\n')
fails env BETA_RESTORE_DB_IMAGE= MOCK_SNAPSHOT_MUST_NOT_RUN=1 "$beta/restore-remote.sh"
grep -q 'digest-pinned' "$work/output"
fails env BETA_RESTORE_DB_IMAGE=pgvector/pgvector:pg16 MOCK_SNAPSHOT_MUST_NOT_RUN=1 "$beta/restore-remote.sh"
grep -q 'digest-pinned' "$work/output"
test ! -e "$work/unexpected-list"
fails env MOCK_TERM_RESTORE=1 "$beta/restore-remote.sh"
cmp "$work/docker-log" <(printf 'up\ndown\nup\ndown\nup\ndown\n')
test -z "$(ls -A "$TMPDIR")"
MOCK_BLOCK_DUMP=1 "$beta/restore-remote.sh" > "$work/blocked-dump.log" 2>&1 &
blocked_pid=$!
for _ in {1..100}; do [[ -e $work/dump-blocked ]] && break; sleep 0.05; done
test -e "$work/dump-blocked"
kill -TERM "$blocked_pid"
 (sleep 2; kill -KILL "$blocked_pid" 2>/dev/null || true) & watchdog_pid=$!
if wait "$blocked_pid"; then echo 'Blocked restore download ignored TERM' >&2; exit 1; fi
kill "$watchdog_pid" 2>/dev/null || true; wait "$watchdog_pid" 2>/dev/null || true
test -z "$(ls -A "$TMPDIR")"
MOCK_BLOCK_DB_RESTORE=1 "$beta/restore-remote.sh" > "$work/blocked-db-restore.log" 2>&1 &
blocked_pid=$!
for _ in {1..100}; do [[ -e $work/db-restore-blocked ]] && break; sleep 0.05; done
test -e "$work/db-restore-blocked"
kill -TERM "$blocked_pid"
(sleep 2; kill -KILL "$blocked_pid" 2>/dev/null || true) & watchdog_pid=$!
if wait "$blocked_pid"; then echo 'Blocked isolated restore ignored TERM' >&2; exit 1; fi
kill "$watchdog_pid" 2>/dev/null || true; wait "$watchdog_pid" 2>/dev/null || true
test -z "$(ls -A "$TMPDIR")"
ln -s /etc/passwd "$work/core-files/unsafe-link"
fails "$beta/backup-remote.sh"
grep -q 'Could not build the beta backup archive' "$work/output"
rm "$work/core-files/unsafe-link"

# A checksum-valid archive with a missing database-referenced file must fail the restore.
mkdir "$work/unpacked" "$work/empty"
tar -xzf "$work/offsite" -C "$work/unpacked"
tar -czf "$work/unpacked/files.tar.gz" -C "$work/empty" .
(cd "$work/unpacked" && sha256sum database.dump files.tar.gz counts.tsv > SHA256SUMS)
tar -czf "$work/offsite" -C "$work/unpacked" database.dump files.tar.gz counts.tsv SHA256SUMS
fails "$beta/restore-remote.sh"
grep -q 'integrity verification failed' "$work/output"
cmp "$work/docker-log" <(printf 'up\ndown\nup\ndown\nup\ndown\nup\ndown\nup\ndown\n')
test -z "$(ls -A "$TMPDIR")"

"$beta/monitor.sh" host
"$beta/monitor.sh" external
test ! -e "$work/alerts"
fails env MOCK_DISK=81 MOCK_AGE=27 "$beta/monitor.sh" host
fails env MOCK_NO_SNAPSHOTS=1 "$beta/monitor.sh" host
fails env MOCK_FAIL_LIST=1 "$beta/monitor.sh" host
fails env MOCK_HTTP=404 "$beta/monitor.sh" external
fails env MOCK_TLS_EXIT=1 "$beta/monitor.sh" external
fails env MOCK_EXPIRY_EXIT=1 "$beta/monitor.sh" external
cmp "$work/alerts" <(printf 'disk-high\nbackup-stale\nbackup-stale\nbackup-check-failed\nhttps-unavailable\ntls-unavailable\ntls-expiring\n')
printf '%s\n' 'Beta operations acceptance passed'
