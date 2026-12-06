#!/usr/bin/env bash
set -euo pipefail
umask 077
source "$(dirname "$0")/lib.sh"
[[ ( $# == 1 || $# == 2 ) && -f $1 ]] || { echo 'usage: restore-check.sh <backup.tar.gz> [empty-files-destination]' >&2; exit 2; }
if [[ $# == 2 ]] && { [[ ! -d $2 ]] || ! contents=$(find "$2" -mindepth 1 -maxdepth 1 -print -quit) || [[ -n $contents ]]; }; then
  echo 'Files destination must be an empty directory.' >&2
  exit 2
fi
work=$(mktemp -d "${TMPDIR:-/tmp}/ia-restore-check.XXXXXXXX")
temp_db="ia_restore_$(date -u +%s)_${RANDOM}_${RANDOM}"
db_attempted=false
cleanup() {
  local status=$?
  trap - EXIT
  if $db_attempted; then ia_db dropdb --if-exists "$temp_db" >/dev/null || status=1; fi
  rm -rf -- "$work"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# Only regular files of the fixed archive format are accepted; never extract arbitrary paths.
entries=$(tar -tzf "$1" | LC_ALL=C sort)
expected=$(printf '%s\n' SHA256SUMS counts.tsv database.dump files.tar.gz | LC_ALL=C sort)
[[ $entries == "$expected" ]] || { echo 'Unexpected backup archive entries' >&2; exit 1; }
for file in SHA256SUMS counts.tsv database.dump files.tar.gz; do
  [[ $(tar -tvzf "$1" "$file" | cut -c1) == - ]] || { echo 'Backup entries must be regular files' >&2; exit 1; }
  tar -xOzf "$1" "$file" > "$work/$file"
done
# Do not let a forged checksum manifest read paths outside our temporary directory.
[[ $(wc -l < "$work/SHA256SUMS") == 3 ]] || { echo 'Invalid checksum manifest' >&2; exit 1; }
for file in database.dump files.tar.gz counts.tsv; do
  checksum=$(sha256sum "$work/$file"); checksum=${checksum%% *}
  [[ $(grep -Fxc "$checksum  $file" "$work/SHA256SUMS") == 1 ]] || { echo 'Backup checksum mismatch' >&2; exit 1; }
done
# Validate the nested files archive without writing its untrusted contents to disk.
tar -tzf "$work/files.tar.gz" >/dev/null
db_attempted=true
ia_db createdb -T template0 "$temp_db"
ia_db pg_restore --no-owner --no-acl --exit-on-error -d "$temp_db" < "$work/database.dump"
ia_counts "$temp_db" > "$work/actual.tsv"
cmp -- "$work/counts.tsv" "$work/actual.tsv" || { echo 'Restored row counts differ' >&2; exit 1; }
if [[ $# == 2 ]]; then
  ia_db psql -X -A -t -F $'\t' -v ON_ERROR_STOP=1 -d "$temp_db" -c 'select key, size from files order by key' > "$work/files.tsv"
  "$IA_ROOT/deploy/beta/backup-files.sh" "$work/files.tsv" "$work/files.tar.gz" "$2"
fi
printf '%s\n' 'Backup restore check passed'
