#!/usr/bin/env bash
# Shared environment and backup helpers; source from the operational scripts.
IA_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
compose=(docker compose)
IFS=: read -r -a ia_compose_files <<< "${IA_COMPOSE_FILE:-$IA_ROOT/deploy/compose.yml}"
for ia_file in "${ia_compose_files[@]}"; do compose+=(-f "$ia_file"); done
compose+=(--env-file "${IA_COMPOSE_ENV:-$IA_ROOT/deploy/.env}")
if [[ -n ${IA_COMPOSE_PROJECT:-} ]]; then compose+=(-p "$IA_COMPOSE_PROJECT"); fi

ia_db() {
  "${compose[@]}" exec -T db sh -c 'exec "$@" -U "$POSTGRES_USER"' sh "$@"
}
ia_counts() {
  ia_db psql -X -A -t -F $'\t' -v ON_ERROR_STOP=1 -d "$1" -c \
    "select 'users', count(*) from users union all select 'meetings', count(*) from meetings union all select 'meeting_events', count(*) from meeting_events order by 1"
}
ia_prune() {
  local dir=$1 i
  local listing
  local -a copies=()
  listing=$(find "$dir" -maxdepth 1 -type f -name 'ia-backup-*.tar.gz' -printf '%f\n' | LC_ALL=C sort -r)
  if [[ -n $listing ]]; then mapfile -t copies <<< "$listing"; fi
  for ((i=14; i<${#copies[@]}; i++)); do rm -- "$dir/${copies[i]}"; done
}
