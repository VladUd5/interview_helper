#!/usr/bin/env bash
set -euo pipefail
umask 077
beta_dir=$(cd "$(dirname "$0")" && pwd)
source "$beta_dir/backup-common.sh"

check_backup_config
: "${IA_COMPOSE_FILE:?Set IA_COMPOSE_FILE to the beta Compose file(s).}"
: "${IA_COMPOSE_ENV:?Set IA_COMPOSE_ENV to the beta Compose environment file.}"
: "${IA_COMPOSE_PROJECT:?Set IA_COMPOSE_PROJECT to the beta Compose project.}"
work=$(mktemp -d "${TMPDIR:-/tmp}/replika-beta-backup.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
trap 'beta_cancel_child 130' INT
trap 'beta_cancel_child 143' TERM

# The existing script captures the PostgreSQL dump, Core files and validation
# metadata. Stage it privately, with no persistent local plaintext backup.
if beta_run_cancellable env BETA_BACKUP_VALIDATE_FILES=1 BACKUP_DIR="$work" BACKUP_SSH="local:$work" \
  "$beta_dir/../backup.sh" > "$work/archive.path" 2>/dev/null; then
  :
else
  echo 'Could not build the beta backup archive.' >&2
  exit 1
fi
archive=$(< "$work/archive.path")
if beta_run_cancellable restic backup --stdin --stdin-filename "$backup_filename" --host "$backup_host" --tag "$backup_tag" < "$archive" >/dev/null 2>&1; then
  :
else
  echo 'Could not store the beta backup in the encrypted offsite repository.' >&2
  exit 1
fi
if beta_run_cancellable restic forget --host "$backup_host" --tag "$backup_tag" --path "/$backup_filename" --keep-last 14 >/dev/null 2>&1; then
  :
else
  echo 'Encrypted beta backup was stored, but scoped retention could not be applied.' >&2
  exit 1
fi
echo 'Encrypted beta backup stored offsite.'
