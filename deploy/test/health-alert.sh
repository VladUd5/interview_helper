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

# 6. review-worker modelStatus=unavailable triggers alert even when compatible=true
TEST_CORE_BODY='{"ok":true,"reviewWorker":{"online":true,"compatible":true,"modelStatus":"unavailable","lastError":"auth_error"}}' \
run_alert
test "$(wc -l < "$TEST_TG_LOG")" -eq 3
rg -q 'review-worker model unavailable \(error=auth_error\)' "$TEST_TG_LOG"

# Recover from #6
run_alert
test "$(wc -l < "$TEST_TG_LOG")" -eq 4

# 7. Runtime metrics & provider transport alerts (baseline -> spike -> recovery)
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
        elif [[ "$cfg" == *"core.local/internal/metrics"* ]]; then
          url="core_metrics"
        fi
      fi
      ;;
    -d) data="${args[i+1]}" ;;
    http://core.local/api/public/status) url="status" ;;
    http://core.local/internal/metrics) url="core_metrics" ;;
    http://core.local/*) url="core" ;;
    http://node.local/metrics) url="node_metrics" ;;
    http://node.local/*) url="node" ;;
  esac
done
case "$url" in
  core) printf '%s' "$TEST_CORE_BODY" ;;
  node) printf '%s' "$TEST_NODE_BODY" ;;
  status) printf '%s' "$TEST_STATUS_BODY" ;;
  core_metrics) printf '%s' "$TEST_CORE_METRICS" ;;
  node_metrics) printf '%s' "$TEST_NODE_METRICS" ;;
  telegram) printf '%s\n' "$data" >> "$TEST_TG_LOG" ;;
  *) exit 22 ;;
esac
SH
chmod +x "$work/bin/curl"

run_alert_metrics() {
  PATH="$work/bin:$PATH" \
  BETA_ENV_FILE="$work/nonexistent.env" \
  CORE_HEALTH_URL="http://core.local/healthz" \
  NODE_HEALTH_URL="http://node.local/healthz" \
  PUBLIC_STATUS_URL="http://core.local/api/public/status" \
  CORE_METRICS_URL="http://core.local/internal/metrics" \
  NODE_METRICS_URL="http://node.local/metrics" \
  NODE_SECRET="SENTINEL_NODE_SECRET_DO_NOT_LEAK" \
  TLS_CERT_PATH="$work/cert.pem" \
  ALERT_STATE_FILE="$work/state" \
  ALERT_METRICS_STATE_FILE="$work/metrics.state" \
  ALERT_HOST_LABEL="beta-test" \
  TELEGRAM_BOT_TOKEN="SENTINEL_TG_TOKEN_DO_NOT_LEAK" \
  TELEGRAM_CHAT_ID="123456" \
  bash deploy/beta/health-alert.sh
}

# 7a. First run establishes baseline without false counter alerts
out=$(
  TEST_CORE_METRICS='{"http":{"status5xx":10},"dbPool":{"waiting":0},"providerTransport":[{"provider":"openrouter","rttMs":32,"stale":false,"ok":true},{"provider":"nexara","rttMs":44,"stale":false,"ok":true}]}' \
  TEST_NODE_METRICS='{"circuitBreakerTrips":2,"providerErrors":10,"answersFailed":5,"speechConnections":{"provider":"nexara","failed":4},"outbox":0,"eventLoopDelayP99Ms":10}' \
  run_alert_metrics 2>&1
)
test "$(wc -l < "$TEST_TG_LOG")" -eq 4

# 7b. Spike in counters + unhealthy provider transport fires alert without leaking NODE_SECRET
out=$(
  TEST_CORE_METRICS='{"http":{"status5xx":14},"dbPool":{"waiting":0},"providerTransport":[{"provider":"openrouter","rttMs":null,"stale":false,"ok":false},{"provider":"nexara","rttMs":44,"stale":false,"ok":true}]}' \
  TEST_NODE_METRICS='{"circuitBreakerTrips":3,"providerErrors":16,"answersFailed":5,"speechConnections":{"provider":"nexara","failed":8},"outbox":0,"eventLoopDelayP99Ms":10}' \
  run_alert_metrics 2>&1
)
test "$(wc -l < "$TEST_TG_LOG")" -eq 5
rg -q 'core HTTP 5xx spike \(\+4' "$TEST_TG_LOG"
rg -q 'LLM circuit breaker tripped \(\+1' "$TEST_TG_LOG"
rg -q 'node provider errors spike \(\+6' "$TEST_TG_LOG"
rg -q 'STT \(nexara\) connection failures \(\+4' "$TEST_TG_LOG"
rg -q 'Provider transport unhealthy: openrouter \(unreachable\)' "$TEST_TG_LOG"
if printf '%s' "$out" | rg -q 'SENTINEL_NODE_SECRET_DO_NOT_LEAK|SENTINEL_TG_TOKEN_DO_NOT_LEAK'; then
  printf 'Secret leaked to output\n' >&2
  exit 1
fi

# 7c. Quiet next run clears alert
TEST_CORE_METRICS='{"http":{"status5xx":14},"dbPool":{"waiting":0},"providerTransport":[{"provider":"openrouter","rttMs":32,"stale":false,"ok":true},{"provider":"nexara","rttMs":44,"stale":false,"ok":true}]}' \
TEST_NODE_METRICS='{"circuitBreakerTrips":3,"providerErrors":16,"answersFailed":5,"speechConnections":{"provider":"nexara","failed":8},"outbox":0,"eventLoopDelayP99Ms":10}' \
run_alert_metrics
test "$(wc -l < "$TEST_TG_LOG")" -eq 6

printf '%s\n' 'Health alert offline test passed'
