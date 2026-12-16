#!/usr/bin/env bash
# Local acceptance only. Keeps data volumes, removes test containers on exit.
set -euo pipefail
cd "$(dirname "$0")/../.."
for tool in docker openssl ffmpeg curl node; do command -v "$tool" >/dev/null; done
work=$(mktemp -d /tmp/ia-stack.XXXXXXXX)
chmod 755 "$work"
cleanup() {
  if declare -p compose >/dev/null 2>&1; then "${compose[@]}" down >/dev/null; fi
  rm -rf "$work"
}
trap cleanup EXIT
openssl genpkey -algorithm Ed25519 -out "$work/signing.pem" 2>/dev/null
chmod 644 "$work/signing.pem" # disposable test key, readable by the container's unprivileged user
cat > "$work/speech.json" <<'JSON'
[{"lane":"them","atSec":5,"text":"Что такое индекс?"},{"lane":"them","atSec":570,"text":"Что такое транзакция?"}]
JSON
cat > "$work/override.yml" <<YAML
services:
  proxy:
    ports: !override
      - "127.0.0.1:18080:80"
      - "127.0.0.1:18443:443"
  core:
    volumes:
      - $work/signing.pem:/run/signing.pem:ro
  node:
    volumes:
      - $work/speech.json:/run/speech.json:ro
YAML
compose=(docker compose -p ia-stack-test -f deploy/compose.yml -f "$work/override.yml" --env-file deploy/test/stack.env)
"${compose[@]}" up -d --build --wait --wait-timeout 180
"${compose[@]}" exec -T core node apps/core/dist/src/cli.js catalog sync config/catalog.dev.yaml
"${compose[@]}" exec -T core node apps/core/dist/src/cli.js allow add user@mail.ru
"${compose[@]}" exec -T core node apps/core/dist/src/cli.js allow add long@test.local
"${compose[@]}" cp proxy:/data/caddy/pki/authorities/local/root.crt "$work/root.crt"
for seconds in 20 600; do
  ffmpeg -v error -f lavfi -i anullsrc=r=16000:cl=mono -t "$seconds" -c:a pcm_s16le "$work/silence-$seconds.wav"
done
client=(node --conditions=development --import tsx tools/testclient/src/main.ts --addr localhost:18443 --secure --ca "$work/root.crt" --code 000000)
"${client[@]}" --email user@mail.ru --them "$work/silence-20.wav"
for route in healthz metrics internal/catalog; do
  test "$(curl --cacert "$work/root.crt" -s -o /dev/null -w '%{http_code}' "https://localhost:18443/$route")" = 404
done
test "$(curl --cacert "$work/root.crt" -s -o /dev/null -w '%{http_code}' https://localhost:18443/api/v1/audio/capabilities)" = 200
test "$(curl --cacert "$work/root.crt" -s -o /dev/null -w '%{http_code}' https://localhost:18443/)" = 200
test "$(curl --cacert "$work/root.crt" -s -o /dev/null -w '%{http_code}' https://localhost:18443/cabinet/)" = 200
# Inspect actual publication, not unrelated services possibly listening on the host.
for service in node core db; do
  id=$("${compose[@]}" ps -q "$service")
  test "$(docker inspect --format '{{json .HostConfig.PortBindings}}' "$id")" = '{}'
done
"${client[@]}" --email long@test.local --them "$work/silence-600.wav" --expect-no-reconnect | tee "$work/long.log"
# A successful early answer alone must not hide a missing late question.
awk '$1 == "announcement" && $3 + 0 >= 570 { late = 1 } END { exit !late }' "$work/long.log"
printf '%s\n' 'TLS stack acceptance passed'
