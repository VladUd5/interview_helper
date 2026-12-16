#!/usr/bin/env bash
# Periodic health monitor for GhostTalk beta VPS with Telegram alerts and deduplication.
# Intended to be run from cron/systemd timer, e.g. every 5 minutes.
set -euo pipefail

ENV_FILE="${BETA_ENV_FILE:-/etc/replika/beta.env}"
if [[ -r "$ENV_FILE" ]]; then
  while IFS=$'\t' read -r key value; do
    case "$key" in
      TELEGRAM_BOT_TOKEN|TELEGRAM_CHAT_ID|ALERT_HOST_LABEL|DOMAIN|ALERT_STATE_FILE|ALERT_REPEAT_SECONDS|DISK_PATH|DISK_WARN_PCT|TLS_CERT_PATH|TLS_WARN_DAYS|TLS_IP_CERT_PATH|TLS_IP_WARN_HOURS|BETA_COMPOSE_PROJECT)
        export "$key=$value"
        ;;
    esac
  done < <(python3 - "$ENV_FILE" <<'PY'
import pathlib, sys
for raw in pathlib.Path(sys.argv[1]).read_text(encoding="utf-8", errors="replace").splitlines():
    line = raw.strip()
    if not line or line.startswith("#") or "=" not in line:
        continue
    k, v = line.split("=", 1)
    k = k.strip()
    v = v.strip()
    if len(v) >= 2 and v[0] == v[-1] and v[0] in ("'", '"'):
        v = v[1:-1]
    if k.isidentifier() and "\n" not in v and "\t" not in v:
        print(f"{k}\t{v}")
PY
  )
fi

TELEGRAM_BOT_TOKEN="${TELEGRAM_BOT_TOKEN:-}"
TELEGRAM_CHAT_ID="${TELEGRAM_CHAT_ID:-}"
ALERT_HOST_LABEL="${ALERT_HOST_LABEL:-${DOMAIN:-ghosttalk-vps}}"
ALERT_STATE_FILE="${ALERT_STATE_FILE:-/var/lib/replika/health-alert.state}"
ALERT_REPEAT_SECONDS="${ALERT_REPEAT_SECONDS:-3600}"
DISK_PATH="${DISK_PATH:-/}"
DISK_WARN_PCT="${DISK_WARN_PCT:-85}"
TLS_CERT_PATH="${TLS_CERT_PATH:-/var/lib/replika/acme/production/config/live/ghosttalk.tech/fullchain.pem}"
TLS_WARN_DAYS="${TLS_WARN_DAYS:-14}"
TLS_IP_CERT_PATH="${TLS_IP_CERT_PATH:-/var/lib/replika/acme/production/config/live/201.50.112.5/fullchain.pem}"
TLS_IP_WARN_HOURS="${TLS_IP_WARN_HOURS:-48}"
COMPOSE_PROJECT="${BETA_COMPOSE_PROJECT:-replika-beta}"
DRY_RUN="${DRY_RUN:-0}"

issues=()

fetch_core_health() {
  if [[ -n "${CORE_HEALTH_URL:-}" ]]; then
    curl -fsS --max-time 5 "$CORE_HEALTH_URL"
  else
    docker exec "${COMPOSE_PROJECT}-core-1" \
      node -e "fetch('http://127.0.0.1:8090/healthz').then(async r=>{if(!r.ok)process.exit(1);process.stdout.write(await r.text());}).catch(()=>process.exit(1))"
  fi
}

fetch_node_health() {
  if [[ -n "${NODE_HEALTH_URL:-}" ]]; then
    curl -fsS --max-time 5 "$NODE_HEALTH_URL"
  else
    docker exec "${COMPOSE_PROJECT}-node-1" \
      node -e "fetch('http://127.0.0.1:8080/healthz').then(async r=>{if(!r.ok)process.exit(1);process.stdout.write(await r.text());}).catch(()=>process.exit(1))"
  fi
}

fetch_public_status() {
  if [[ -n "${PUBLIC_STATUS_URL:-}" ]]; then
    curl -fsS --max-time 5 "$PUBLIC_STATUS_URL"
  else
    docker exec "${COMPOSE_PROJECT}-core-1" \
      node -e "fetch('http://127.0.0.1:8090/api/public/status').then(async r=>{if(!r.ok)process.exit(1);process.stdout.write(await r.text());}).catch(()=>process.exit(1))"
  fi
}

# 1. Core + review-worker health
if core_json=$(fetch_core_health 2>/dev/null); then
  core_check=$(printf '%s' "$core_json" | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
    if not data.get("ok"):
        print("core /healthz returned ok=false")
    else:
        rw = data.get("reviewWorker")
        if isinstance(rw, dict) and rw.get("compatible") is not True:
            online = "true" if rw.get("online") else "false"
            print(f"review-worker offline or incompatible (online={online})")
except Exception:
    print("core /healthz returned invalid JSON")
')
  if [[ -n "$core_check" ]]; then
    issues+=("$core_check")
  fi
else
  issues+=("core /healthz unreachable")
fi

# 2. Node health
if node_json=$(fetch_node_health 2>/dev/null); then
  node_check=$(printf '%s' "$node_json" | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
    if not data.get("ok"):
        print("node /healthz returned ok=false")
    elif data.get("core") == "down":
        print("node reports core connection is down")
except Exception:
    print("node /healthz returned invalid JSON")
')
  if [[ -n "$node_check" ]]; then
    issues+=("$node_check")
  fi
else
  issues+=("node /healthz unreachable")
fi

# 3. Disk usage
if disk_pct=$(df -P "$DISK_PATH" 2>/dev/null | awk 'NR==2 {gsub(/%/, "", $5); print $5}'); then
  if [[ "$disk_pct" =~ ^[0-9]+$ ]] && (( disk_pct >= DISK_WARN_PCT )); then
    issues+=("disk usage on ${DISK_PATH} is ${disk_pct}% (threshold ${DISK_WARN_PCT}%)")
  fi
fi

# 4. TLS certificate expiry (domain 90-day + IP 6-day shortlived)
if [[ -n "$TLS_CERT_PATH" && -r "$TLS_CERT_PATH" ]]; then
  warn_sec=$(( TLS_WARN_DAYS * 86400 ))
  if ! openssl x509 -checkend "$warn_sec" -noout -in "$TLS_CERT_PATH" >/dev/null 2>&1; then
    issues+=("TLS certificate ${TLS_CERT_PATH} expires within ${TLS_WARN_DAYS} days")
  fi
fi
if [[ -n "$TLS_IP_CERT_PATH" && -r "$TLS_IP_CERT_PATH" ]]; then
  ip_warn_sec=$(( TLS_IP_WARN_HOURS * 3600 ))
  if ! openssl x509 -checkend "$ip_warn_sec" -noout -in "$TLS_IP_CERT_PATH" >/dev/null 2>&1; then
    issues+=("IP TLS certificate ${TLS_IP_CERT_PATH} expires within ${TLS_IP_WARN_HOURS} hours")
  fi
fi

# 5. External AI / STT providers & models status
if status_json=$(fetch_public_status 2>/dev/null); then
  while IFS= read -r line; do
    if [[ -n "$line" ]]; then
      issues+=("$line")
    fi
  done < <(printf '%s' "$status_json" | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
    servers = data.get("servers") or {}
    speech = servers.get("speech") or {}
    llm = servers.get("llm") or {}
    if speech.get("status") == "red":
        print("STT provider degraded (speech=red)")
    if llm.get("status") == "red":
        print("LLM providers degraded (llm=red)")
    for m in data.get("models") or []:
        if isinstance(m, dict) and m.get("status") == "red":
            name = str(m.get("name") or "unknown").strip()
            kind = str(m.get("kind") or "model").strip()
            print(f"AI model unavailable: {name} ({kind})")
except Exception:
    print("core /api/public/status returned invalid JSON")
')
else
  issues+=("core /api/public/status unreachable")
fi

send_telegram() {
  local text="$1"
  if [[ "$DRY_RUN" = "1" ]]; then
    printf '%s\n' "$text"
    return 0
  fi
  if [[ -z "$TELEGRAM_BOT_TOKEN" || -z "$TELEGRAM_CHAT_ID" ]]; then
    printf 'health-alert: TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is not set\n' >&2
    return 1
  fi
  local payload
  payload=$(TELEGRAM_CHAT_ID="$TELEGRAM_CHAT_ID" ALERT_TEXT="$text" python3 -c '
import json, os
print(json.dumps({
    "chat_id": os.environ["TELEGRAM_CHAT_ID"],
    "text": os.environ["ALERT_TEXT"],
    "disable_web_page_preview": True,
}))
')
  # Pass URL via stdin config so the bot token never appears in process arguments.
  printf 'url = "https://api.telegram.org/bot%s/sendMessage"\n' "$TELEGRAM_BOT_TOKEN" | \
    curl -fsS --max-time 10 -K - \
      -H 'Content-Type: application/json' \
      -d "$payload" >/dev/null
}

mkdir -p "$(dirname "$ALERT_STATE_FILE")"
now_ts=$(date +%s)
prev_sig=""
prev_ts=0
if [[ -r "$ALERT_STATE_FILE" ]]; then
  IFS='|' read -r prev_ts prev_sig < "$ALERT_STATE_FILE" || true
  [[ "$prev_ts" =~ ^[0-9]+$ ]] || prev_ts=0
fi

if (( ${#issues[@]} == 0 )); then
  if [[ -n "$prev_sig" ]]; then
    send_telegram "[OK] GhostTalk (${ALERT_HOST_LABEL}): all checks recovered."
    rm -f "$ALERT_STATE_FILE"
  fi
  exit 0
fi

sig=$(printf '%s\n' "${issues[@]}" | sha256sum | awk '{print $1}')
should_send=0
if [[ "$sig" != "$prev_sig" ]]; then
  should_send=1
elif (( now_ts - prev_ts >= ALERT_REPEAT_SECONDS )); then
  should_send=1
fi

if (( should_send == 1 )); then
  msg="[ALERT] GhostTalk (${ALERT_HOST_LABEL}):"
  for item in "${issues[@]}"; do
    msg+=$'\n'"- ${item}"
  done
  send_telegram "$msg"
  printf '%s|%s\n' "$now_ts" "$sig" > "$ALERT_STATE_FILE"
fi
