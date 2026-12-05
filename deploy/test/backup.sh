#!/usr/bin/env bash
# Standalone local T38 acceptance. Never touches an existing deployment.
set -euo pipefail
cd "$(dirname "$0")/../.."
for tool in docker openssl tar sha256sum; do command -v "$tool" >/dev/null; done
work=$(mktemp -d /tmp/ia-backup-test.XXXXXXXX)
chmod 755 "$work"
export IA_COMPOSE_PROJECT="ia-backup-test-$$"
export IA_COMPOSE_ENV="$PWD/deploy/test/stack.env"
export IA_COMPOSE_FILE="$PWD/deploy/compose.yml:$work/override.yml"
export BACKUP_DIR="$work/source"
export BACKUP_SSH="local:$work/receiver"
compose=(docker compose -p "$IA_COMPOSE_PROJECT" -f deploy/compose.yml -f "$work/override.yml" --env-file "$IA_COMPOSE_ENV")
cleanup() {
  "${compose[@]}" down -v >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
openssl genpkey -algorithm Ed25519 -out "$work/signing.pem" 2>/dev/null
chmod 644 "$work/signing.pem"
cat > "$work/override.yml" <<YAML
services:
  core:
    volumes:
      - $work/signing.pem:/run/signing.pem:ro
YAML
# No proxy, no published ports, no real providers. Uses the locally built T37 image.
"${compose[@]}" up -d --build --wait --wait-timeout 180 db core
"${compose[@]}" exec -T db psql -U ia -d ia -v ON_ERROR_STOP=1 <<'SQL'
insert into users (id,email) values ('10000000-0000-4000-8000-000000000001','backup@test.local');
insert into meetings (id,user_id,title,started_at,state,last_event_at) values
('20000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','backup fixture',now(),'active',now());
insert into meeting_events (id,meeting_id,at,type,payload) values
('30000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001',now(),'service','{"kind":"meeting_open"}');
SQL
"${compose[@]}" exec -T core node -e "require('node:fs').writeFileSync('/app/data/files/backup-fixture.txt', 'backup fixture')"
deploy/admin.sh allow add admin-check@test.local
test "$(deploy/admin.sh allow list)" = admin-check@test.local
# Retention must propagate listing errors, not silently report success.
if bash -c 'set -euo pipefail; source deploy/lib.sh; find() { return 42; }; ia_prune /tmp'; then
  echo 'retention accepted a failed directory listing' >&2; exit 1
fi
# RED before implementation: required backup executable does not exist.
deploy/backup.sh
mkdir "$work/unpack"
archives=("$work"/receiver/ia-backup-*.tar.gz)
test "${#archives[@]}" = 1
archive=${archives[0]}
test -s "$archive"
tar -xzf "$archive" -C "$work/unpack"
(cd "$work/unpack" && sha256sum --check SHA256SUMS)
tar -xOf "$work/unpack/files.tar.gz" ./backup-fixture.txt | cmp - <(printf 'backup fixture')
deploy/restore-check.sh "$archive"
# A corrupted manifest must fail instead of falsely claiming a successful restore.
printf 'users\t999999\nmeetings\t1\nmeeting_events\t1\n' > "$work/unpack/counts.tsv"
(cd "$work/unpack" && sha256sum database.dump files.tar.gz counts.tsv > SHA256SUMS)
tar -czf "$work/bad-counts.tar.gz" -C "$work/unpack" database.dump files.tar.gz counts.tsv SHA256SUMS
if deploy/restore-check.sh "$work/bad-counts.tar.gz"; then
  echo 'restore-check accepted incorrect row counts' >&2; exit 1
fi
# Failed delivery must return nonzero and leave no partial .tar.gz in receiver.
printf 'not a directory' > "$work/not-a-directory"
if BACKUP_SSH="local:$work/not-a-directory" deploy/backup.sh; then
  echo 'backup accepted an invalid destination' >&2; exit 1
fi
# Exercise SSH command generation and remote retention without any network calls.
# Seed remote with 15 old archives: next publication must prune them to 14.
mkdir "$work/mock-ssh"
for ((i=0; i<15; i++)); do printf -v old '%02d' "$i"; : > "$work/mock-ssh/ia-backup-20000101T000000Z-$old.tar.gz"; done
ssh() { bash -c "${!#}"; }
export -f ssh
BACKUP_SSH="fake-host:$work/mock-ssh" deploy/backup.sh
unset -f ssh
archives=("$work"/mock-ssh/ia-backup-*.tar.gz)
test "${#archives[@]}" = 14
# Pruning must retain exactly 14 of our backups and preserve unrelated archives.
mkdir -p "$work/receiver"
printf 'unrelated' > "$work/receiver/unrelated.tar.gz"
for ((i=0; i<16; i++)); do deploy/backup.sh; done
for dir in "$work/source" "$work/receiver"; do
  archives=("$dir"/ia-backup-*.tar.gz)
  test "${#archives[@]}" = 14
done
test -f "$work/receiver/unrelated.tar.gz"
# Temporary validation databases must have been removed, including on the failure path.
remaining=$("${compose[@]}" exec -T db psql -U ia -d ia -Atc "select count(*) from pg_database where datname <> all(array['ia','postgres','template0','template1'])")
test "$remaining" = 0
printf '%s\n' 'Backup acceptance passed'
