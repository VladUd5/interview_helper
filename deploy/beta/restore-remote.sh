#!/usr/bin/env bash
set -euo pipefail
umask 077
beta_dir=$(cd "$(dirname "$0")" && pwd)
source "$beta_dir/backup-common.sh"

snapshot=${1:-latest}
if (( $# > 1 )) || [[ $snapshot != latest && ! $snapshot =~ ^[0-9a-f]{64}$ ]]; then
  echo 'Usage: restore-remote.sh [latest|full-snapshot-id]' >&2
  exit 2
fi
db_image=${BETA_RESTORE_DB_IMAGE:-}
if [[ ! $db_image =~ ^[A-Za-z0-9][A-Za-z0-9._/:-]*@sha256:[0-9a-f]{64}$ ]]; then
  echo 'Set BETA_RESTORE_DB_IMAGE to a digest-pinned container image reference.' >&2
  exit 2
fi

check_backup_config
if [[ $snapshot == latest ]]; then
  if ! metadata=$(latest_backup_snapshot) || [[ -z $metadata ]]; then
    echo 'Could not identify a beta snapshot in the offsite repository.' >&2
    exit 1
  fi
  snapshot=${metadata%% *}
fi
work=$(mktemp -d "${TMPDIR:-/tmp}/replika-beta-restore.XXXXXXXX")
project="replika-restore-${work##*.}"
project=${project,,}
compose=(docker compose -f "$work/compose.yml" --env-file /dev/null -p "$project")
db_attempted=false
cleanup() {
  local status=$?
  if $db_attempted && ! "${compose[@]}" down --volumes >/dev/null 2>&1; then
    printf 'Could not remove isolated restore project %s.\n' "$project" >&2
    status=1
  fi
  rm -rf -- "$work"
  exit "$status"
}
trap cleanup EXIT
trap 'beta_cancel_child 130' INT
trap 'beta_cancel_child 143' TERM

if beta_run_cancellable restic dump "$snapshot" "/$backup_filename" > "$work/$backup_filename" 2>/dev/null; then
  :
else
  echo 'Could not download the beta backup from the encrypted offsite repository.' >&2
  exit 1
fi

cat > "$work/compose.yml" <<YAML
services:
  db:
    image: $db_image
    environment:
      POSTGRES_USER: ia
      POSTGRES_DB: ia
      POSTGRES_PASSWORD: \${BETA_RESTORE_PG_PASSWORD:?}
    healthcheck:
      test: [CMD-SHELL, "pg_isready -h 127.0.0.1 -U ia -d ia"]
      interval: 2s
      timeout: 3s
      retries: 30
    networks: [isolated]
networks:
  isolated:
    internal: true
YAML

BETA_RESTORE_PG_PASSWORD=$(openssl rand -hex 32)
export BETA_RESTORE_PG_PASSWORD
db_attempted=true
if "${compose[@]}" up -d --pull never --wait --wait-timeout 90 db >/dev/null 2>&1; then
  :
else
  echo 'Could not start the isolated restore database; check Docker and the local PostgreSQL image.' >&2
  exit 1
fi
mkdir "$work/core-files"
# Replace rather than extend any live Compose configuration. Validate and
# extract Core files against the restored database before claiming success.
if beta_run_cancellable env IA_COMPOSE_FILE="$work/compose.yml" IA_COMPOSE_ENV=/dev/null IA_COMPOSE_PROJECT="$project" \
  "$beta_dir/../restore-check.sh" "$work/$backup_filename" "$work/core-files" >/dev/null 2>&1; then
  :
else
  echo 'Restored database or backup integrity verification failed.' >&2
  exit 1
fi
echo 'Offsite beta backup verified: restored database and Core files in isolation.'
