#!/usr/bin/env bash
# Offline test for deploy/beta/health-alert.sh with stubbed curl, df, and openssl.
set -euo pipefail
cd "$(dirname "$0")/../.."

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

mkdir -p "$work/bin"
export TEST_TG_LOG="$work/telegram.log"
export TEST_CORE_BODY='{"ok":true,"reviewWorker":{"online":true,"compatible":true}}'
export TEST_NODE_BODY='{"ok":true,"core":"ok"}'
export TEST_STATUS_BODY='{"servers":{"speech":{"status":"green"},"llm":{"status":"green"}},"models":[{"name":"Nexara","kind":"speech","status":"green","latencyMs":120}]}'
export TEST_DISK_PCT=40
export TEST_TLS_OK=1

cat > "$work/bin/curl" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
url=""
data=""
args=("$@")
for ((i=0; i<${#args[@]}; i++)); do
  case "${args[i]}" in
    -K)
      if [[ "${args[i+1]}" = "-" ]]; then
        cfg=$(cat)
        if [[ "$cfg" == *"api.telegram.org"* ]]; then
          url="telegram"
        fi
      fi
      ;;
    -d) data="${args[i+1]}" ;;
    http://core.local/api/public/status) url="status" ;;
    http://core.local/*) url="core" ;;
    http://node.local/*) url="node" ;;
  esac
done
case "$url" in
  core) printf '%s' "$TEST_CORE_BODY" ;;
  node) printf '%s' "$TEST_NODE_BODY" ;;
  status) printf '%s' "$TEST_STATUS_BODY" ;;
  telegram) printf '%s\n' "$data" >> "$TEST_TG_LOG" ;;
  *) exit 22 ;;
esac
SH

cat > "$work/bin/df" <<'SH'
#!/usr/bin/env bash
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n'
printf '/dev/vda1 1000 500 500 %s%% /\n' "$TEST_DISK_PCT"
SH

cat > "$work/bin/openssl" <<'SH'
#!/usr/bin/env bash
[[ "${TEST_TLS_OK:-1}" = "1" ]]
SH

chmod +x "$work/bin/"*
touch "$work/cert.pem"

run_alert() {
  PATH="$work/bin:$PATH" \
  BETA_ENV_FILE="$work/nonexistent.env" \
  CORE_HEALTH_URL="http://core.local/healthz" \
  NODE_HEALTH_URL="http://node.local/healthz" \
  PUBLIC_STATUS_URL="http://core.local/api/public/status" \
  TLS_CERT_PATH="$work/cert.pem" \
  ALERT_STATE_FILE="$work/state" \
  ALERT_HOST_LABEL="beta-test" \
  TELEGRAM_BOT_TOKEN="SENTINEL_TG_TOKEN_DO_NOT_LEAK" \
  TELEGRAM_CHAT_ID="123456" \
  bash deploy/beta/health-alert.sh
}

# 1. Healthy state -> no Telegram messages
out=$(run_alert 2>&1)
[[ ! -f "$TEST_TG_LOG" ]]

# 2. Degraded state (review-worker offline + disk 92% + expiring TLS + red AI model) -> 1 alert
out=$(
  TEST_CORE_BODY='{"ok":true,"reviewWorker":{"online":false,"compatible":false}}' \
  TEST_STATUS_BODY='{"servers":{"speech":{"status":"red"},"llm":{"status":"green"}},"models":[{"name":"Nexara","kind":"speech","status":"red","latencyMs":null}]}' \
  TEST_DISK_PCT=92 \
  TEST_TLS_OK=0 \
  run_alert 2>&1
)
[[ -f "$TEST_TG_LOG" ]]
test "$(wc -l < "$TEST_TG_LOG")" -eq 1
rg -q 'review-worker offline' "$TEST_TG_LOG"
rg -q 'disk usage on / is 92%' "$TEST_TG_LOG"
rg -q 'TLS certificate' "$TEST_TG_LOG"
rg -q 'STT provider degraded' "$TEST_TG_LOG"
rg -q 'AI model unavailable: Nexara' "$TEST_TG_LOG"
if printf '%s' "$out" | rg -q 'SENTINEL_TG_TOKEN_DO_NOT_LEAK'; then
  printf 'Telegram token leaked to output\n' >&2
  exit 1
fi

# 3. Same degraded state -> deduplicated, still 1 alert
TEST_CORE_BODY='{"ok":true,"reviewWorker":{"online":false,"compatible":false}}' \
TEST_STATUS_BODY='{"servers":{"speech":{"status":"red"},"llm":{"status":"green"}},"models":[{"name":"Nexara","kind":"speech","status":"red","latencyMs":null}]}' \
TEST_DISK_PCT=92 \
TEST_TLS_OK=0 \
run_alert
test "$(wc -l < "$TEST_TG_LOG")" -eq 1

# 4. Recovery -> sends [OK] message and clears state
run_alert
test "$(wc -l < "$TEST_TG_LOG")" -eq 2
rg -q '\[OK\] GhostTalk \(beta-test\): all checks recovered' "$TEST_TG_LOG"
[[ ! -f "$work/state" ]]

# 5. Healthy again -> stays silent
run_alert
test "$(wc -l < "$TEST_TG_LOG")" -eq 2

printf '%s\n' 'Health alert offline test passed'
