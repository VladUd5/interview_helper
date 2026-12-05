#!/usr/bin/env bash
set -euo pipefail
umask 077
source "$(dirname "$0")/lib.sh"
: "${BACKUP_SSH:?Set BACKUP_SSH=local:/directory or user@host:/directory}"
backup_dir=${BACKUP_DIR:-$IA_ROOT/data/backups}
mkdir -p "$backup_dir"
# Serialise backups so concurrent jobs cannot race retention/publication.
exec 9>"$backup_dir/.backup.lock"
flock -n 9 || { echo 'Another backup is running' >&2; exit 1; }
work=$(mktemp -d "$backup_dir/.working.XXXXXXXX")
temp_db="ia_backup_$(date -u +%s)_${RANDOM}_${RANDOM}"
db_created=false
cleanup() {
  local status=$?
  trap - EXIT
  if $db_created; then ia_db dropdb --if-exists "$temp_db" >/dev/null || status=1; fi
  rm -rf -- "$work"
  exit "$status"
}
trap cleanup EXIT
# The archive's row counts come from this dump, never from a newer live snapshot.
"${compose[@]}" exec -T db sh -c 'exec pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc --no-owner --no-acl' > "$work/database.dump"
ia_db createdb -T template0 "$temp_db"
db_created=true
ia_db pg_restore --no-owner --no-acl --exit-on-error -d "$temp_db" < "$work/database.dump"
ia_counts "$temp_db" > "$work/counts.tsv"
"${compose[@]}" exec -T core sh -c 'exec tar -czf - -C "$FILES_DIR" .' > "$work/files.tar.gz"
(cd "$work" && sha256sum database.dump files.tar.gz counts.tsv > SHA256SUMS)
name="ia-backup-$(date -u +%Y%m%dT%H%M%S.%NZ)-${work##*.}.tar.gz"
tar -czf "$work/archive.partial" -C "$work" database.dump files.tar.gz counts.tsv SHA256SUMS
mv -- "$work/archive.partial" "$backup_dir/$name"
ia_prune "$backup_dir"
if [[ $BACKUP_SSH == local:* ]]; then
  target=${BACKUP_SSH#local:}
  [[ $target == /* ]] || { echo 'Local backup target must be absolute' >&2; exit 1; }
  mkdir -p "$target"
  if [[ $(realpath "$target") != $(realpath "$backup_dir") ]]; then
    partial=$(mktemp "$target/.ia-backup.XXXXXXXX.partial")
    if ! cp -- "$backup_dir/$name" "$partial" || ! mv -- "$partial" "$target/$name"; then
      rm -f -- "$partial"; exit 1
    fi
  fi
  ia_prune "$target"
else
  host=${BACKUP_SSH%%:*}
  target=${BACKUP_SSH#*:}
  # Deliberately limit SSH destinations to avoid ambiguous shell/SCP parsing.
  [[ $host =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$ && $target =~ ^/[a-zA-Z0-9_./-]+$ && $BACKUP_SSH == *:* ]] || {
    echo 'SSH target must be user@host:/absolute/path using letters, digits, _, ., /, -' >&2; exit 1;
  }
  # Input is the archive, not shell code. Only validated destination/name are interpolated.
  ssh -o BatchMode=yes -- "$host" "
set -eu
umask 077
mkdir -p '$target'
partial='$target/.$name.partial'
list=
trap 'rm -f \"\$partial\" \"\$list\"' EXIT HUP INT TERM
cat > \"\$partial\"
mv -- \"\$partial\" '$target/$name'
list=\$(mktemp '$target/.ia-retention.XXXXXXXX')
find '$target' -maxdepth 1 -type f -name 'ia-backup-*.tar.gz' -printf '%f\n' > \"\$list\"
LC_ALL=C sort -r -o \"\$list\" \"\$list\"
count=0
while IFS= read -r old; do
  case \"\$old\" in ia-backup-*.tar.gz) ;; *) echo 'Invalid backup filename' >&2; exit 1;; esac
  count=\$((count + 1))
  if [ \"\$count\" -gt 14 ]; then rm -- \"$target/\$old\"; fi
done < \"\$list\"
" < "$backup_dir/$name"
fi
printf '%s\n' "$backup_dir/$name"
