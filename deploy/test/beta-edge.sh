#!/usr/bin/env bash
# Offline acceptance: only Compose rendering and stubbed Certbot/Docker calls.
set -euo pipefail
cd "$(dirname "$0")/../.."
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

digest=$(printf 'a%.0s' {1..64})
export BETA_NODE_SHA256=$digest BETA_CORE_SHA256=$digest BETA_REVIEW_WORKER_SHA256=$digest BETA_CADDY_SHA256=$digest BETA_POSTGRES_SHA256=$digest
export BETA_ACME_DIR="$work/acme"
cat > "$work/env" <<'ENV'
DOMAIN=201.50.112.5
POSTGRES_PASSWORD=fixture
NODE_SECRET=fixture
JWT_PRIVATE_KEY=fixture
NODE_ENV=development
DEBUG_TEXT=1
DEV_FIXED_CODE=000000
FAKE_SPEECH_SCRIPT=/tmp/fake.json
REPLIKA_CODEX_BIN=/usr/local/bin/codex
DEEPGRAM_API_KEY=fixture-deepgram
PROVIDER_OPENROUTER_KEY=fixture-openrouter
PROVIDER_GETAPI_KEY=fixture-getapi
PROVIDER_POLZA_KEY=fixture-polza
PROVIDER_GETAPI_RU_KEY=fixture-getapi-ru
NEXARA_API_KEY=fixture-nexara
REVIEW_WORKER_SECRET=fixture-review
REVIEW_MODEL_API_KEY=fixture-review-model
RAG_EMBEDDING_API_KEY=fixture-rag-embed
MAX_MEETINGS=40
ENV
compose=(docker compose -f deploy/compose.yml -f deploy/beta/compose.yml --env-file "$work/env")
"${compose[@]}" config --format json | node --input-type=module -e '
  import assert from "node:assert/strict";
  import { readFileSync } from "node:fs";
  const { services } = JSON.parse(readFileSync(0, "utf8"));
  for (const [name, service] of Object.entries(services)) {
    if (name === "node" || name === "core" || name === "review-worker") {
      assert.match(service.image, /^sha256:[a-f0-9]{64}$/);
      assert.equal(service.pull_policy, "never");
    } else {
      assert.match(service.image, /@sha256:[a-f0-9]{64}$/);
    }
    assert.equal(service.build, undefined);
    assert.deepEqual((service.ports ?? []).map(port => [port.host_ip, port.published, port.target, port.protocol]),
      name === "proxy" ? [["0.0.0.0", "80", 80, "tcp"], ["0.0.0.0", "443", 443, "tcp"]] : []);
  }
  assert.equal(services.node.environment.MAX_MEETINGS, "5");
  assert.equal(services.node.environment.DEBUG_TEXT, "0");
  assert.equal(services.node.environment.FAKE_SPEECH_SCRIPT, "");
  assert.equal(services.node.environment.REPLIKA_CODEX_BIN, "");
  assert.equal(services.core.environment.NODE_ENV, "production");
  assert.equal(services.core.environment.RAG_EMBEDDING_ENABLED, "false");
  assert.equal(services.core.environment.RAG_EMBEDDING_API_KEY, "fixture-rag-embed");
  assert.equal(services.node.environment.PROVIDER_OPENROUTER_URL, "https://openrouter.ai/api/v1");
  assert.equal(services.node.environment.PROVIDER_OPENROUTER_KEY, "fixture-openrouter");
  assert.ok(!Object.hasOwn(services.core.environment, "PROVIDER_OPENROUTER_KEY"));
  assert.equal(services.node.environment.PROVIDER_GETAPI_URL, "https://api.getapi.trade/v1");
  assert.equal(services.node.environment.PROVIDER_GETAPI_KEY, "fixture-getapi");
  assert.equal(services.node.environment.PROVIDER_POLZA_URL, "https://polza.ai/api/v1");
  assert.equal(services.node.environment.PROVIDER_POLZA_KEY, "fixture-polza");
  assert.equal(services.node.environment.PROVIDER_GETAPI_RU_URL, "https://api.getapi.ru/v1");
  assert.equal(services.node.environment.PROVIDER_GETAPI_RU_KEY, "fixture-getapi-ru");
  assert.equal(services.node.environment.SPEECH_PROVIDER, "deepgram");
  assert.equal(services.node.environment.DEEPGRAM_API_KEY, "fixture-deepgram");
  for (const service of [services.core, services.db, services.proxy]) {
    for (const key of ["PROVIDER_GETAPI_KEY", "PROVIDER_POLZA_KEY", "PROVIDER_GETAPI_RU_KEY", "NEXARA_API_KEY", "DEEPGRAM_API_KEY"]) {
      assert.ok(!Object.hasOwn(service.environment ?? {}, key));
    }
  }
  for (const service of [services.node, services["review-worker"], services.db, services.proxy]) {
    for (const key of ["RAG_EMBEDDING_API_KEY", "RAG_EMBEDDING_ENABLED", "RAG_EMBEDDING_URL"]) {
      assert.ok(!Object.hasOwn(service.environment ?? {}, key));
    }
  }
  assert.equal(services.core.environment.REVIEW_WORKER_SECRET, "fixture-review");
  assert.ok(!Object.hasOwn(services.node.environment, "REVIEW_WORKER_SECRET"));
  assert.equal(services["review-worker"].network_mode, undefined);
  assert.ok(Object.hasOwn(services["review-worker"].networks ?? {}, "internal"));
  assert.ok(!Object.hasOwn(services["review-worker"].networks ?? {}, "edge"));
  assert.equal(services["review-worker"].depends_on?.core?.condition, "service_healthy");
  assert.equal(services["review-worker"].environment.REVIEW_CORE_URL, "http://core:8090");
  assert.equal(services["review-worker"].environment.REVIEW_WORKER_SECRET, "fixture-review");
  assert.equal(services["review-worker"].environment.REVIEW_CONCURRENCY, "1");
  assert.equal(services["review-worker"].environment.REVIEW_MODEL_URL, "https://api.getapi.trade/v1");
  assert.equal(services["review-worker"].environment.REVIEW_MODEL_API_KEY, "fixture-review-model");
  for (const forbidden of ["DATABASE_URL", "NODE_SECRET", "JWT_PRIVATE_KEY", "NEXARA_API_KEY", "RAG_EMBEDDING_API_KEY"]) {
    assert.ok(!Object.hasOwn(services["review-worker"].environment ?? {}, forbidden));
  }
  assert.ok(!Object.hasOwn(services.core.environment, "REVIEW_MODEL_API_KEY"));
  assert.ok(Object.hasOwn(services.core.networks, "beta-desktop"));
  assert.ok(Object.hasOwn(services.proxy.networks, "beta-desktop"));
  assert.ok(!Object.hasOwn(services.proxy.networks, "internal"));
  assert.ok(services.proxy.volumes.some(volume => volume.source.endsWith("/beta/Caddyfile") && volume.read_only));
  assert.ok(!services.proxy.volumes.some(volume => volume.target === "/var/www/downloads"));
'
mkdir -p "$work/nexara-keys" "$work/nexara-state"
export NEXARA_KEYS_HOST_DIR="$work/nexara-keys"
export NEXARA_STATE_HOST_DIR="$work/nexara-state"
target_compose=(docker compose -f deploy/compose.yml -f deploy/beta/compose.yml -f deploy/beta/compose.models02.yml --env-file "$work/env")
"${target_compose[@]}" config --format json | node --input-type=module -e '
  import assert from "node:assert/strict";
  import { readFileSync } from "node:fs";
  const { services } = JSON.parse(readFileSync(0, "utf8"));
  const env = services.node.environment;
  assert.equal(env.SPEECH_PROVIDER, "nexara");
  assert.equal(env.DEEPGRAM_API_KEY, "");
  assert.equal(env.FAKE_SPEECH_SCRIPT, "");
  assert.equal(env.REPLIKA_CODEX_BIN, "");
  assert.equal(env.NEXARA_API_KEY, "fixture-nexara");
  assert.equal(env.NEXARA_DELAY_MS, "80");
  assert.equal(env.NEXARA_KEY_STATE_FILE, "/var/lib/replika/nexara-state/usage.json");
  assert.equal(env.NEXARA_KEY_DEFAULT_MINUTES, "120");
  assert.equal(env.NEXARA_KEY_MIN_RUB, "1");
  assert.equal(env.NEXARA_BILLING_SYNC_ENABLED, "1");
  assert.equal(env.NEXARA_BILLING_SYNC_INTERVAL_MS, "86400000");
  assert.equal(env.OPENROUTER_STT_FALLBACK, "1");
  assert.equal(env.OPENROUTER_STT_MODEL, "google/gemini-2.5-flash");
  assert.equal(env.LLM_FIRST_TOKEN_HARD_MS, "12000");
  assert.equal(env.LLM_FIRST_TOKEN_SOFT_MS, "6000");
  assert.equal(env.RACE_ON_DEADLINE, "0");
  assert.ok((services.node.volumes ?? []).some(volume => volume.target === "/var/lib/replika/nexara-state" && !volume.read_only));
  assert.equal(services.core.environment.EXPECTED_SPEECH_PROVIDER, "nexara");
  assert.equal(services.core.environment.TARGET_CATALOG_FILE, "config/catalog.nexara.yaml");
  assert.equal(services.core.environment.RAG_EMBEDDING_ENABLED, "false");
  assert.equal(services.core.environment.RAG_EMBEDDING_API_KEY, "fixture-rag-embed");
  for (const service of [services.core, services.db, services.proxy, services["review-worker"]]) {
    assert.ok(!Object.hasOwn(service.environment ?? {}, "NEXARA_API_KEY"));
    assert.ok(!Object.hasOwn(service.environment ?? {}, "NEXARA_API_KEYS"));
    assert.ok(!Object.hasOwn(service.environment ?? {}, "NEXARA_API_KEYS_FILE"));
    assert.ok(!(service.volumes ?? []).some(volume => volume.target === "/run/secrets/nexara"));
    assert.ok(!(service.volumes ?? []).some(volume => volume.target === "/var/lib/replika/nexara-state"));
  }
  for (const service of [services.node, services["review-worker"], services.db, services.proxy]) {
    assert.ok(!Object.hasOwn(service.environment ?? {}, "RAG_EMBEDDING_API_KEY"));
  }
'
NEXARA_API_KEY='' NEXARA_API_KEYS='' NEXARA_API_KEYS_FILE='/run/secrets/nexara/api_keys_nexara' \
  "${target_compose[@]}" config --format json | node --input-type=module -e '
  import assert from "node:assert/strict";
  import { readFileSync } from "node:fs";
  const { services } = JSON.parse(readFileSync(0, "utf8"));
  assert.equal(services.node.environment.NEXARA_API_KEY, "");
  assert.equal(services.node.environment.NEXARA_API_KEYS_FILE, "/run/secrets/nexara/api_keys_nexara");
  assert.ok((services.node.volumes ?? []).some(volume => volume.target === "/run/secrets/nexara" && volume.read_only));
  for (const service of [services.core, services.db, services.proxy, services["review-worker"]]) {
    assert.ok(!Object.hasOwn(service.environment ?? {}, "NEXARA_API_KEYS_FILE"));
    assert.ok(!Object.hasOwn(service.environment ?? {}, "NEXARA_API_KEYS"));
    assert.ok(!(service.volumes ?? []).some(volume => volume.target === "/run/secrets/nexara"));
  }
'
NEXARA_API_KEY='' NEXARA_API_KEYS='nx-pool-a,nx-pool-b' NEXARA_API_KEYS_FILE='' \
  "${target_compose[@]}" config --format json | node --input-type=module -e '
  import assert from "node:assert/strict";
  import { readFileSync } from "node:fs";
  const { services } = JSON.parse(readFileSync(0, "utf8"));
  assert.equal(services.node.environment.NEXARA_API_KEY, "");
  assert.equal(services.node.environment.NEXARA_API_KEYS, "nx-pool-a,nx-pool-b");
  assert.equal(services.node.environment.NEXARA_API_KEYS_FILE, "");
'
# Verify review-worker does not inherit PROVIDER_GETAPI_KEY when REVIEW_MODEL_API_KEY is unset.
grep -v '^REVIEW_MODEL_API_KEY=' "$work/env" > "$work/env-no-review-key"
docker compose -f deploy/compose.yml -f deploy/beta/compose.yml --env-file "$work/env-no-review-key" config --format json | node --input-type=module -e '
  import assert from "node:assert/strict";
  import { readFileSync } from "node:fs";
  const { services } = JSON.parse(readFileSync(0, "utf8"));
  assert.equal(services["review-worker"].environment.REVIEW_MODEL_API_KEY, "");
'
# Verify Caddy routing does not widen to internal/health/metrics or DB endpoints.
if rg -q '/internal|/healthz|/metrics|5432' deploy/beta/Caddyfile; then
  printf '%s\n' 'Caddyfile exposed an internal endpoint.' >&2
  exit 1
fi
for hdr in 'Strict-Transport-Security' 'X-Content-Type-Options' 'X-Frame-Options' 'Referrer-Policy' 'Permissions-Policy'; do
  rg -q "$hdr" deploy/beta/Caddyfile || { printf 'Caddyfile missing security header: %s\n' "$hdr" >&2; exit 1; }
done
# Offline catalog preflight via Admin CLI (no DB, no secrets).
env -i PATH="$PATH" HOME="$HOME" \
  node --conditions=development --import tsx apps/core/src/cli.ts \
  catalog sync config/catalog.nexara.yaml --dry-run --offline --target-nexara --delay-ms 80 --speech-provider nexara \
  > "$work/catalog-preflight.out"
rg -q 'nexara-realtime \(nexara, 80 мс\)' "$work/catalog-preflight.out"
if env -i PATH="$PATH" HOME="$HOME" \
  node --conditions=development --import tsx apps/core/src/cli.ts \
  catalog sync config/catalog.nexara.yaml --dry-run --offline --target-nexara --delay-ms 120 --speech-provider nexara \
  2> "$work/catalog-delay.err"; then
  printf '%s\n' 'Catalog preflight accepted non-80 Nexara delay.' >&2
  exit 1
fi
if env -i PATH="$PATH" HOME="$HOME" \
  node --conditions=development --import tsx apps/core/src/cli.ts \
  catalog sync config/catalog.dev.yaml --dry-run --offline --target-nexara \
  2> "$work/catalog-dev.err"; then
  printf '%s\n' 'Catalog preflight accepted fake dev catalog for Nexara target.' >&2
  exit 1
fi

# Offline deploy-remote.sh --dry-run validation (stub ssh/scp to prove VPS is never touched).
mkdir -p "$work/no-ssh-bin"
cat > "$work/no-ssh-bin/ssh" <<'SH'
#!/usr/bin/env bash
printf '%s\n' 'ERROR: ssh must never be called in --dry-run mode' >&2
exit 99
SH
cp "$work/no-ssh-bin/ssh" "$work/no-ssh-bin/scp"
chmod +x "$work/no-ssh-bin/ssh" "$work/no-ssh-bin/scp"
PATH="$work/no-ssh-bin:$PATH" \
  NEXARA_API_KEY="SENTINEL_SECRET_DO_NOT_LEAK" \
  RAG_EMBEDDING_API_KEY="SENTINEL_RAG_SECRET_DO_NOT_LEAK" \
  DRY_RUN=1 \
  deploy/beta/deploy-remote.sh all --sync-catalog > "$work/deploy-dryrun.out" 2>&1
rg -q 'tarball audit ok' "$work/deploy-dryrun.out"
rg -q 'DRY RUN complete' "$work/deploy-dryrun.out"
if rg -q 'SENTINEL_SECRET_DO_NOT_LEAK|SENTINEL_RAG_SECRET_DO_NOT_LEAK' "$work/deploy-dryrun.out"; then
  printf '%s\n' 'deploy-remote.sh --dry-run leaked secrets to output.' >&2
  exit 1
fi
if PATH="$work/no-ssh-bin:$PATH" NEXARA_DELAY_MS=120 DRY_RUN=1 deploy/beta/deploy-remote.sh all --sync-catalog > "$work/deploy-delay.out" 2>&1; then
  printf '%s\n' 'deploy-remote.sh accepted non-80 NEXARA_DELAY_MS.' >&2
  exit 1
fi
PATH="$work/no-ssh-bin:$PATH" deploy/beta/deploy-remote.sh rollback --dry-run > "$work/deploy-rollback-dryrun.out" 2>&1
rg -q 'DRY RUN complete' "$work/deploy-rollback-dryrun.out"
BETA_CADDYFILE=./beta/Caddyfile.bootstrap "${compose[@]}" config | rg -q 'source: .*/beta/Caddyfile.bootstrap$'
if BETA_NODE_SHA256='' "${compose[@]}" config --quiet 2> "$work/config-error"; then
  printf '%s\n' 'Missing image digest was accepted.' >&2
  exit 1
fi
rg -q 'BETA_NODE_SHA256' "$work/config-error"

# Certbot normally returns success even if a deploy hook cannot reload Caddy. Exercise that case.
mkdir "$work/bin"
cat > "$work/bin/certbot" <<'SH'
#!/usr/bin/env bash
set -eu
printf 'certbot %s\n' "$*" >> "$TEST_LOG"
[[ $1 != --version ]] || { echo "certbot ${TEST_CERTBOT_VERSION:-5.4.0}"; exit 0; }
action=$1
shift
args=("$@")
for ((i=0; i<${#args[@]}; i++)); do
  case ${args[i]} in
    --config-dir) config_dir=${args[i+1]} ;;
    --deploy-hook) hook=${args[i+1]} ;;
    --cert-name) cert_name=${args[i+1]} ;;
  esac
done
lineage="$config_dir/live/${cert_name:-201.50.112.5}"
case $action in
  certonly)
    mkdir -p "$lineage"
    printf 'first cert\n' > "$lineage/fullchain.pem"
    ;;
  renew)
    if [[ ${TEST_ROTATE_CERT:-0} = 1 ]]; then
      for renewed in "$config_dir/live/201.50.112.5" "$config_dir/live/ghosttalk.tech"; do
        if [[ -s $renewed/fullchain.pem ]]; then
          printf 'renewed cert\n' > "$renewed/fullchain.pem"
          RENEWED_LINEAGE="$renewed" bash -c "$hook" || true
        fi
      done
    fi
    ;;
esac
SH
cat > "$work/bin/docker" <<'SH'
#!/usr/bin/env bash
set -eu
printf 'docker %s\n' "$*" >> "$TEST_LOG"
[[ ${TEST_RELOAD_FAIL:-0} = 0 ]]
SH
chmod +x "$work/bin/"*
export PATH="$work/bin:$PATH" TEST_LOG="$work/log"
script=deploy/beta/certificate.sh
if TEST_CERTBOT_VERSION=5.3.0 "$script" staging ops@example.invalid 2> "$work/error"; then
  exit 1
fi
rg -q '5\.4' "$work/error"
if "$script" production ops@example.invalid 2> "$work/error"; then
  exit 1
fi
rg -q 'staging' "$work/error"
if "$script" domain-production ops@example.invalid 2> "$work/error"; then
  exit 1
fi
rg -q 'domain staging certificate' "$work/error"
"$script" staging ops@example.invalid
"$script" production --register-unsafely-without-email
"$script" domain-staging ops@example.invalid
"$script" domain-production --register-unsafely-without-email
rg -q 'certonly .*--config-dir .*/staging/config .*--webroot .*--preferred-profile shortlived .*--ip-address 201\.50\.112\.5 .*acme-staging-v02\.' "$TEST_LOG"
rg -q 'certonly .*--config-dir .*/production/config .*--webroot .*--preferred-profile shortlived .*--ip-address 201\.50\.112\.5 .*--register-unsafely-without-email .*acme-v02\.' "$TEST_LOG"
rg -q 'certonly .*--config-dir .*/staging/config .*--cert-name ghosttalk\.tech .*--webroot .*--domains ghosttalk\.tech .*--domains www\.ghosttalk\.tech .*acme-staging-v02\.' "$TEST_LOG"
rg -q 'certonly .*--config-dir .*/production/config .*--cert-name ghosttalk\.tech .*--webroot .*--domains ghosttalk\.tech .*--domains www\.ghosttalk\.tech .*--register-unsafely-without-email .*acme-v02\.' "$TEST_LOG"
"$script" renew
rg -q 'docker compose .* exec -T proxy caddy reload --force --config /etc/caddy/Caddyfile --adapter caddyfile' "$TEST_LOG"
count=$(rg -c '^docker ' "$TEST_LOG")
"$script" renew
test "$(rg -c '^docker ' "$TEST_LOG")" = "$count"
if TEST_ROTATE_CERT=1 TEST_RELOAD_FAIL=1 "$script" renew; then
  printf '%s\n' 'Caddy reload failure was ignored.' >&2
  exit 1
fi
"$script" renew
count_after_retry=$(rg -c '^docker ' "$TEST_LOG")
test "$count_after_retry" -gt "$count"
"$script" renew
test "$(rg -c '^docker ' "$TEST_LOG")" = "$count_after_retry"
printf '%s\n' 'Beta edge offline acceptance passed'
