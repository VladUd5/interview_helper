#!/usr/bin/env bash
# Periodic health monitor for GhostTalk beta VPS with Telegram alerts and deduplication.
# Intended to be run from cron/systemd timer, e.g. every 5 minutes.
set -euo pipefail

ENV_FILE="${BETA_ENV_FILE:-/etc/replika/beta.env}"
if [[ -r "$ENV_FILE" ]]; then
  while IFS=$'\t' read -r key value; do
    case "$key" in
      TELEGRAM_BOT_TOKEN|TELEGRAM_CHAT_ID|ALERT_HOST_LABEL|DOMAIN|ALERT_STATE_FILE|ALERT_METRICS_STATE_FILE|ALERT_REPEAT_SECONDS|DISK_PATH|DISK_WARN_PCT|RAM_WARN_PCT|TLS_CERT_PATH|TLS_WARN_DAYS|TLS_IP_CERT_PATH|TLS_IP_WARN_HOURS|BETA_COMPOSE_PROJECT|NODE_SECRET|CORE_5XX_WARN|NODE_PROVIDER_ERR_WARN|NODE_ANSWERS_FAIL_WARN|NODE_CB_WARN|NODE_SPEECH_FAIL_WARN|OUTBOX_WARN|DB_POOL_WAIT_WARN|EVENT_LOOP_WARN_MS)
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
ALERT_METRICS_STATE_FILE="${ALERT_METRICS_STATE_FILE:-${ALERT_STATE_FILE}.metrics}"
ALERT_REPEAT_SECONDS="${ALERT_REPEAT_SECONDS:-3600}"
DISK_PATH="${DISK_PATH:-/}"
DISK_WARN_PCT="${DISK_WARN_PCT:-85}"
RAM_WARN_PCT="${RAM_WARN_PCT:-90}"
CORE_5XX_WARN="${CORE_5XX_WARN:-3}"
NODE_PROVIDER_ERR_WARN="${NODE_PROVIDER_ERR_WARN:-5}"
NODE_ANSWERS_FAIL_WARN="${NODE_ANSWERS_FAIL_WARN:-3}"
NODE_CB_WARN="${NODE_CB_WARN:-1}"
NODE_SPEECH_FAIL_WARN="${NODE_SPEECH_FAIL_WARN:-3}"
OUTBOX_WARN="${OUTBOX_WARN:-50}"
DB_POOL_WAIT_WARN="${DB_POOL_WAIT_WARN:-5}"
EVENT_LOOP_WARN_MS="${EVENT_LOOP_WARN_MS:-500}"
NODE_SECRET="${NODE_SECRET:-}"
MEMINFO_PATH="${MEMINFO_PATH:-/proc/meminfo}"
CHECK_HOST_RAM="${CHECK_HOST_RAM:-1}"
CHECK_DOCKER="${CHECK_DOCKER:-auto}"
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

fetch_node_metrics() {
  if [[ -n "${NODE_METRICS_URL:-}" ]]; then
    curl -fsS --max-time 5 "$NODE_METRICS_URL"
  elif [[ -z "${NODE_HEALTH_URL:-}" ]]; then
    docker exec "${COMPOSE_PROJECT}-node-1" \
      node -e "fetch('http://127.0.0.1:8080/metrics').then(async r=>{if(!r.ok)process.exit(1);process.stdout.write(await r.text());}).catch(()=>process.exit(1))"
  else
    return 1
  fi
}

fetch_core_metrics() {
  if [[ -n "${CORE_METRICS_URL:-}" ]]; then
    if [[ -n "$NODE_SECRET" ]]; then
      printf 'header = "x-node-secret: %s"\n' "$NODE_SECRET" | \
        curl -fsS --max-time 5 -K - "$CORE_METRICS_URL"
    else
      curl -fsS --max-time 5 "$CORE_METRICS_URL"
    fi
  elif [[ -z "${CORE_HEALTH_URL:-}" && -n "$NODE_SECRET" ]]; then
    local hdr
    hdr=$(NODE_SECRET="$NODE_SECRET" python3 -c 'import json,os; print(json.dumps({"x-node-secret": os.environ["NODE_SECRET"]}))')
    _HDR="$hdr" docker exec -e _HDR "${COMPOSE_PROJECT}-core-1" \
      node -e "const h=JSON.parse(process.env._HDR||'{}');fetch('http://127.0.0.1:8090/internal/metrics',{headers:h}).then(async r=>{if(!r.ok)process.exit(1);process.stdout.write(await r.text());}).catch(()=>process.exit(1))"
  else
    return 1
  fi
}

# 1. Core + review-worker health
if core_json=$(fetch_core_health 2>/dev/null); then
  while IFS= read -r line; do
    if [[ -n "$line" ]]; then
      issues+=("$line")
    fi
  done < <(printf '%s' "$core_json" | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
    if not data.get("ok"):
        print("core /healthz returned ok=false")
    else:
        rw = data.get("reviewWorker")
        if isinstance(rw, dict):
            if rw.get("compatible") is not True:
                online = "true" if rw.get("online") else "false"
                print(f"review-worker offline or incompatible (online={online})")
            if rw.get("modelStatus") == "unavailable":
                err = str(rw.get("lastError") or "unknown").strip()
                print(f"review-worker model unavailable (error={err})")
except Exception:
    print("core /healthz returned invalid JSON")
')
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

# 3. Disk usage & host RAM
if disk_pct=$(df -P "$DISK_PATH" 2>/dev/null | awk 'NR==2 {gsub(/%/, "", $5); print $5}'); then
  if [[ "$disk_pct" =~ ^[0-9]+$ ]] && (( disk_pct >= DISK_WARN_PCT )); then
    issues+=("disk usage on ${DISK_PATH} is ${disk_pct}% (threshold ${DISK_WARN_PCT}%)")
  fi
fi

if [[ "$CHECK_HOST_RAM" = "1" && -r "$MEMINFO_PATH" ]]; then
  ram_pct=$(python3 - "$MEMINFO_PATH" <<'PY'
import pathlib, sys
info = {}
for line in pathlib.Path(sys.argv[1]).read_text(encoding="utf-8", errors="replace").splitlines():
    parts = line.split()
    if len(parts) >= 2 and parts[1].isdigit():
        info[parts[0].rstrip(":")] = int(parts[1])
total = info.get("MemTotal", 0)
avail = info.get("MemAvailable", 0)
if total > 0:
    print(int(round(((total - avail) / total) * 100)))
PY
  )
  if [[ "$ram_pct" =~ ^[0-9]+$ ]] && (( ram_pct >= RAM_WARN_PCT )); then
    issues+=("host RAM usage is ${ram_pct}% (threshold ${RAM_WARN_PCT}%)")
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

# 6. Docker container state, OOMKilled, and restart count increases
docker_restarts_json="{}"
do_docker=0
if [[ "$CHECK_DOCKER" = "1" ]]; then
  do_docker=1
elif [[ "$CHECK_DOCKER" = "auto" && -z "${CORE_HEALTH_URL:-}" && -z "${NODE_HEALTH_URL:-}" ]]; then
  do_docker=1
fi
if (( do_docker == 1 )); then
  docker_lines=""
  for svc in proxy core node review-worker db; do
    cname="${COMPOSE_PROJECT}-${svc}-1"
    if info=$(docker inspect -f '{{.State.Status}}|{{.State.OOMKilled}}|{{.RestartCount}}' "$cname" 2>/dev/null); then
      docker_lines+="${svc}|${info}"$'\n'
    else
      issues+=("container ${cname} is missing")
    fi
  done
  docker_restarts_json=$(DOCKER_LINES="$docker_lines" python3 -c '
import json, os
out = {}
for line in os.environ.get("DOCKER_LINES", "").splitlines():
    parts = line.split("|")
    if len(parts) == 4:
        svc, st, oom, rc = parts
        out[svc] = {"status": st, "oom": oom.strip().lower() == "true", "restarts": int(rc) if rc.strip().isdigit() else 0}
print(json.dumps(out))
')
fi

# 7. Runtime metrics & provider transport probes
node_metrics_json=""
if [[ -n "${NODE_METRICS_URL:-}" || -z "${NODE_HEALTH_URL:-}" ]]; then
  node_metrics_json=$(fetch_node_metrics 2>/dev/null || echo "__UNREACHABLE__")
fi
core_metrics_json=""
if [[ -n "${CORE_METRICS_URL:-}" || ( -z "${CORE_HEALTH_URL:-}" && -n "$NODE_SECRET" ) ]]; then
  core_metrics_json=$(fetch_core_metrics 2>/dev/null || echo "__UNREACHABLE__")
fi

while IFS= read -r line; do
  if [[ -n "$line" ]]; then
    issues+=("$line")
  fi
done < <(
  METRICS_STATE_FILE="$ALERT_METRICS_STATE_FILE" \
  DRY_RUN="$DRY_RUN" \
  NODE_METRICS_JSON="$node_metrics_json" \
  CORE_METRICS_JSON="$core_metrics_json" \
  DOCKER_STATE_JSON="$docker_restarts_json" \
  CORE_5XX_WARN="$CORE_5XX_WARN" \
  NODE_PROVIDER_ERR_WARN="$NODE_PROVIDER_ERR_WARN" \
  NODE_ANSWERS_FAIL_WARN="$NODE_ANSWERS_FAIL_WARN" \
  NODE_CB_WARN="$NODE_CB_WARN" \
  NODE_SPEECH_FAIL_WARN="$NODE_SPEECH_FAIL_WARN" \
  OUTBOX_WARN="$OUTBOX_WARN" \
  DB_POOL_WAIT_WARN="$DB_POOL_WAIT_WARN" \
  EVENT_LOOP_WARN_MS="$EVENT_LOOP_WARN_MS" \
  python3 - <<'PY'
import json, os, pathlib

state_path = pathlib.Path(os.environ["METRICS_STATE_FILE"])
dry_run = os.environ.get("DRY_RUN") == "1"
try:
    prev = json.loads(state_path.read_text(encoding="utf-8"))
    if not isinstance(prev, dict):
        prev = {}
except Exception:
    prev = {}

nxt = dict(prev)
alerts = []

def check_delta(key: str, current: int, threshold: int, label: str):
    had_prev = key in prev and isinstance(prev[key], (int, float))
    prev_val = int(prev[key]) if had_prev else current
    nxt[key] = current
    if not had_prev:
        return
    delta = current if current < prev_val else (current - prev_val)
    if delta >= threshold:
        alerts.append(f"{label} (+{delta}, threshold {threshold})")

# Docker state & restart delta
try:
    docker_state = json.loads(os.environ.get("DOCKER_STATE_JSON") or "{}")
except Exception:
    docker_state = {}
if isinstance(docker_state, dict):
    for svc, info in docker_state.items():
        if not isinstance(info, dict):
            continue
        if info.get("status") != "running":
            alerts.append(f"container {svc} is not running (status={info.get('status')})")
        if info.get("oom"):
            alerts.append(f"container {svc} was OOM killed")
        restarts = info.get("restarts")
        if isinstance(restarts, int):
            check_delta(f"docker_restarts.{svc}", restarts, 1, f"container {svc} restarted")

# Node metrics
raw_nm = os.environ.get("NODE_METRICS_JSON", "")
if raw_nm == "__UNREACHABLE__":
    alerts.append("node /metrics unreachable")
elif raw_nm:
    try:
        nm = json.loads(raw_nm)
        if isinstance(nm, dict):
            check_delta("node.circuitBreakerTrips", int(nm.get("circuitBreakerTrips") or 0), int(os.environ["NODE_CB_WARN"]), "LLM circuit breaker tripped")
            check_delta("node.providerErrors", int(nm.get("providerErrors") or 0), int(os.environ["NODE_PROVIDER_ERR_WARN"]), "node provider errors spike")
            check_delta("node.answersFailed", int(nm.get("answersFailed") or 0), int(os.environ["NODE_ANSWERS_FAIL_WARN"]), "node failed answers spike")
            sc = nm.get("speechConnections")
            if isinstance(sc, dict):
                check_delta("node.speechFailed", int(sc.get("failed") or 0), int(os.environ["NODE_SPEECH_FAIL_WARN"]), f"STT ({sc.get('provider', 'speech')}) connection failures")
            outbox = int(nm.get("outbox") or 0)
            if outbox >= int(os.environ["OUTBOX_WARN"]):
                alerts.append(f"node outbox backlog is {outbox} (threshold {os.environ['OUTBOX_WARN']})")
            ev_p99 = float(nm.get("eventLoopDelayP99Ms") or 0)
            if ev_p99 >= float(os.environ["EVENT_LOOP_WARN_MS"]):
                alerts.append(f"node event loop p99 is {round(ev_p99, 1)}ms (threshold {os.environ['EVENT_LOOP_WARN_MS']}ms)")
    except Exception:
        alerts.append("node /metrics returned invalid JSON")

# Core metrics & provider transport
raw_cm = os.environ.get("CORE_METRICS_JSON", "")
if raw_cm == "__UNREACHABLE__":
    alerts.append("core /internal/metrics unreachable")
elif raw_cm:
    try:
        cm = json.loads(raw_cm)
        if isinstance(cm, dict):
            http = cm.get("http") or {}
            check_delta("core.status5xx", int(http.get("status5xx") or 0), int(os.environ["CORE_5XX_WARN"]), "core HTTP 5xx spike")
            db = cm.get("dbPool") or {}
            waiting = int(db.get("waiting") or 0)
            if waiting >= int(os.environ["DB_POOL_WAIT_WARN"]):
                alerts.append(f"core DB pool waiting queue is {waiting} (threshold {os.environ['DB_POOL_WAIT_WARN']})")
            for item in cm.get("providerTransport") or []:
                if isinstance(item, dict) and item.get("ok") is False:
                    prov = str(item.get("provider") or "unknown").strip()
                    reason = "stale" if item.get("stale") else "unreachable"
                    alerts.append(f"Provider transport unhealthy: {prov} ({reason})")
    except Exception:
        alerts.append("core /internal/metrics returned invalid JSON")

if not dry_run and (docker_state or (raw_nm and raw_nm != "__UNREACHABLE__") or (raw_cm and raw_cm != "__UNREACHABLE__")):
    state_path.parent.mkdir(parents=True, exist_ok=True)
    state_path.write_text(json.dumps(nxt, sort_keys=True) + "\n", encoding="utf-8")

for msg in alerts:
    print(msg)
PY
)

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
    if [[ "$DRY_RUN" != "1" ]]; then
      rm -f "$ALERT_STATE_FILE"
    fi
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
  if [[ "$DRY_RUN" != "1" ]]; then
    printf '%s|%s\n' "$now_ts" "$sig" > "$ALERT_STATE_FILE"
  fi
fi
