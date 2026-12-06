#!/usr/bin/env bash
# Shared restic configuration and snapshot selection for the beta tooling.

backup_host=${BETA_BACKUP_HOST:-replika-beta}
backup_tag=replika-beta
backup_filename=backup.tar.gz

beta_child_pid=
beta_cancel_child() {
  local status=$1
  trap - INT TERM
  if [[ -n ${beta_child_pid:-} ]]; then
    # Each long phase has its own session so nested Docker/Restic processes
    # receive cancellation before the caller removes temporary state.
    kill -TERM -- "-$beta_child_pid" 2>/dev/null || kill -TERM "$beta_child_pid" 2>/dev/null || true
    wait "$beta_child_pid" 2>/dev/null || true
    beta_child_pid=
  fi
  exit "$status"
}
beta_run_cancellable() {
  setsid -- "$@" <&0 &
  beta_child_pid=$!
  local status=0
  wait "$beta_child_pid" || status=$?
  beta_child_pid=
  return "$status"
}

check_backup_config() {
  case ${RESTIC_REPOSITORY:-} in
    s3:https://?*|rest:https://?*) ;;
    *) echo 'Set RESTIC_REPOSITORY to the offsite s3:https:// or rest:https:// repository.' >&2; return 1 ;;
  esac
  local password_file=${RESTIC_PASSWORD_FILE:-}
  if [[ -z ${RESTIC_PASSWORD:-} && ( ! -f $password_file || ! -r $password_file || ! -s $password_file ) ]]; then
    echo 'Set RESTIC_PASSWORD or RESTIC_PASSWORD_FILE for the encrypted repository.' >&2
    return 1
  fi
  # Only use the repository just validated, even if inherited variables name another one.
  unset RESTIC_REPOSITORY_FILE
  command -v restic >/dev/null || { echo 'restic is required.' >&2; return 1; }
}

latest_backup_snapshot() {
  timeout 45s restic snapshots --json --host "$backup_host" --tag "$backup_tag" 2>/dev/null |
    python3 -c '
import json
import re
import sys
from datetime import datetime

snapshots = json.load(sys.stdin)
if not isinstance(snapshots, list):
    raise ValueError("Expected a snapshot list")
if snapshots:
    def timestamp(snapshot):
        value = snapshot["time"].replace("Z", "+00:00")
        # Go emits RFC3339Nano (one to nine fractional digits); Python 3.10
        # requires exactly six when a fractional part is present.
        value = re.sub(
            r"\.(\d+)(?=[+-]\d{2}:\d{2}$)",
            lambda match: "." + (match.group(1) + "000000")[:6],
            value,
        )
        time = datetime.fromisoformat(value)
        if time.tzinfo is None:
            raise ValueError("Snapshot time is missing an offset")
        return time.timestamp()

    latest = max(snapshots, key=timestamp)
    if not re.fullmatch(r"[0-9a-f]{64}", latest["id"]):
        raise ValueError("Invalid snapshot id")
    print(latest["id"], int(timestamp(latest)))
' 2>/dev/null
}
