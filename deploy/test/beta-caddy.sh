#!/usr/bin/env bash
# Offline Caddy integration: cached image, loopback-only ports, disposable IP SAN.
set -euo pipefail
cd "$(dirname "$0")/../.."
root=$PWD
ip=201.50.112.5
image=${BETA_TEST_CADDY_IMAGE:-caddy:2}
work=$(mktemp -d)
container=
cleanup() {
  if [[ -n $container ]]; then docker rm -f "$container" >/dev/null; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
mkdir -p "$work/webroot/.well-known/acme-challenge" "$work/live/$ip" "$work/live/ghosttalk.tech"
printf 'example-token' > "$work/webroot/.well-known/acme-challenge/probe"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=$ip" -addext "subjectAltName=IP:$ip" \
  -keyout "$work/live/$ip/privkey.pem" -out "$work/live/$ip/fullchain.pem" 2>/dev/null

cp "$work/live/$ip/fullchain.pem" "$work/live/$ip/privkey.pem" "$work/live/ghosttalk.tech/"

start_proxy() {
  container=$(docker run -d --pull=never --publish 127.0.0.1::80 --publish 127.0.0.1::443 \
    --add-host node:127.0.0.1 --add-host core:127.0.0.1 \
    --mount "type=bind,source=$root/deploy/beta/$1,target=/etc/caddy/Caddyfile,readonly" \
    --mount "type=bind,source=$work/live,target=/etc/letsencrypt/live,readonly" \
    --mount "type=bind,source=$work/webroot,target=/var/www/acme,readonly" "$image")
  local http_binding https_binding
  http_binding=$(docker port "$container" 80/tcp)
  https_binding=$(docker port "$container" 443/tcp)
  http=(curl --noproxy '*' -fsS --connect-to "$ip:80:$http_binding")
  https=(curl --noproxy '*' -sS --cacert "$work/live/$ip/fullchain.pem" --connect-to "$ip:443:$https_binding")
}

assert_http() {
  local status
  test "$("${http[@]}" --retry 8 --retry-all-errors --retry-delay 1 "http://$ip/.well-known/acme-challenge/probe")" = example-token
  status=$("${http[@]}" -o /dev/null -w '%{http_code} %{redirect_url}' "http://$ip/path?q=1")
  test "$status" = "308 https://$ip/path?q=1"
}

start_proxy Caddyfile.bootstrap
assert_http
docker rm -f "$container" >/dev/null
container=

start_proxy Caddyfile
assert_http
for path in /healthz /metrics /internal/catalog /internal/review-worker/claim /service/document-search /cabinet-other; do
  test "$("${https[@]}" -o /dev/null -w '%{http_code}' "https://$ip$path")" = 404
  test "$("${https[@]}" -o /dev/null -w '%{http_code}' -H 'Content-Type: application/grpc' "https://$ip$path")" = 404
done
# A 502 is expected: these paths reach a proxy handler, but no backend is running.
for path in /api/v1/audio/capabilities /desktop/v1/history /cabinet /cabinet/ /cabinet/app.js /cabinet/style.css /cabinet/api/me; do
  test "$("${https[@]}" -o /dev/null -w '%{http_code}' "https://$ip$path")" = 502
done
for path in /interview.InterviewService/StreamAudio /assistant.v1.MeetingService/StreamAudio; do
  status=$("${https[@]}" --http2 -o /dev/null -w '%{http_code} %{http_version}' -H 'Content-Type: application/grpc' -X POST "https://$ip$path")
  if [[ $status != '502 2' ]]; then
    printf 'Expected HTTP/2 proxy routing for %s; got %s\n' "$path" "$status" >&2
    exit 1
  fi
done
# Validated IP SAN and reachable while a forced config reload leaves the container running.
docker exec "$container" caddy reload --force --config /etc/caddy/Caddyfile --adapter caddyfile
test "$("${https[@]}" -o /dev/null -w '%{http_code}' "https://$ip/metrics")" = 404
printf '%s\n' 'Beta Caddy offline integration passed'
