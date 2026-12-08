#!/usr/bin/env bash
# Send Replika beta monitor alerts to Telegram with per-code deduplication.
# Invoked by deploy/beta/monitor.sh as: alert-telegram.sh <code> <message>
set -euo pipefail

code=${1:-unknown}
message=${2:-No details provided.}

env_file=${TELEGRAM_ENV_FILE:-/etc/replika/telegram.env}
if [[ -f $env_file && -r $env_file ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$env_file"
  set +a
fi

if [[ -z ${TELEGRAM_BOT_TOKEN:-} || -z ${TELEGRAM_CHAT_ID:-} ]]; then
  echo 'Telegram alert skipped: TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is not configured.' >&2
  exit 0
fi

cooldown=${TELEGRAM_ALERT_COOLDOWN_SEC:-1800}
state_dir=${TELEGRAM_ALERT_STATE_DIR:-/var/lib/replika/alerts}
mkdir -p "$state_dir"
safe_code=$(printf '%s' "$code" | tr -cd 'a-zA-Z0-9._-')
state_file="$state_dir/${safe_code:-unknown}.ts"
now=$(date -u +%s)

if [[ -f $state_file ]]; then
  last=$(cat "$state_file" 2>/dev/null || echo 0)
  if [[ $last =~ ^[0-9]+$ ]] && (( now - last < cooldown )); then
    exit 0
  fi
fi

host_label=${TELEGRAM_ALERT_HOST:-$(hostname -s 2>/dev/null || echo replika-beta)}
text=$(printf '[Replika %s] %s\n%s' "$host_label" "$code" "$message")

curl -fsS --connect-timeout 5 --max-time 12 \
  -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage" \
  --data-urlencode "chat_id=${TELEGRAM_CHAT_ID}" \
  --data-urlencode "text=${text}" \
  --data-urlencode "disable_web_page_preview=true" >/dev/null

printf '%s\n' "$now" > "$state_file"
