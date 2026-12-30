#!/usr/bin/env bash
# Reproducible remote deploy to the beta VPS:
# - Local preflight (--dry-run / DRY_RUN=1) validates catalog, Compose variants,
#   and strict tarball packaging without touching the VPS or printing secrets.
# - Uploads a minimal allowlisted source tarball, builds core/node/review-worker
#   on the VPS, updates /etc/replika/beta.env, waits for healthchecks (including
#   review-worker readiness), optionally runs explicit target catalog sync with
#   pre-sync backup, and rolls back env + containers + catalog on failure.
#
# Usage:
#   deploy/beta/deploy-remote.sh [all|core|node|review-worker] [--dry-run] [--sync-catalog] [--catalog config/catalog.nexara.yaml] [--allow-active]
#   deploy/beta/deploy-remote.sh sync-catalog [--dry-run] [--catalog config/catalog.nexara.yaml] [--allow-active]
#   deploy/beta/deploy-remote.sh rollback [--dry-run] [--env-backup <path>] [--catalog-backup <path>] [--allow-active]
set -euo pipefail

action=""
dry_run=${DRY_RUN:-0}
sync_catalog=0
catalog_file="config/catalog.nexara.yaml"
allow_active=0
env_backup=""
catalog_backup=""

usage() {
  cat >&2 <<'USAGE'
Usage:
  deploy-remote.sh [all|core|node|review-worker] [--dry-run] [--sync-catalog] [--catalog <path>] [--allow-active]
  deploy-remote.sh sync-catalog [--dry-run] [--catalog <path>] [--allow-active]
  deploy-remote.sh rollback [--dry-run] [--env-backup <path>] [--catalog-backup <path>] [--allow-active]
USAGE
  exit 2
}

while [[ $# -gt 0 ]]; do
  case $1 in
    all|core|node|review-worker|sync-catalog|rollback)
      [[ -z $action ]] || usage
      action=$1
      shift
      ;;
    --dry-run)
      dry_run=1
      shift
      ;;
    --sync-catalog)
      sync_catalog=1
      shift
      ;;
    --catalog)
      [[ $# -ge 2 ]] || usage
      catalog_file=$2
      shift 2
      ;;
    --allow-active)
      allow_active=1
      shift
      ;;
    --env-backup)
      [[ $# -ge 2 ]] || usage
      env_backup=$2
      shift 2
      ;;
    --catalog-backup)
      [[ $# -ge 2 ]] || usage
      catalog_backup=$2
      shift 2
      ;;
    -h|--help)
      usage
      ;;
    *)
      usage
      ;;
  esac
done

target=${action:-all}
if [[ $target == sync-catalog ]]; then
  sync_catalog=1
fi

# Reject unsafe catalog paths; only relative YAML files under config/ are allowed.
if [[ ! $catalog_file =~ ^config/[A-Za-z0-9._-]+\.ya?ml$ || $catalog_file == *".."* ]]; then
  echo "ERROR: Invalid --catalog path (must be a safe relative path under config/): $catalog_file" >&2
  exit 2
fi
if [[ -n $env_backup && ! $env_backup =~ ^/etc/replika/[A-Za-z0-9._-]+$ ]]; then
  echo "ERROR: Invalid --env-backup path (must be under /etc/replika/): $env_backup" >&2
  exit 2
fi
if [[ -n $catalog_backup && ! $catalog_backup =~ ^/etc/replika/[A-Za-z0-9._-]+$ ]]; then
  echo "ERROR: Invalid --catalog-backup path (must be under /etc/replika/): $catalog_backup" >&2
  exit 2
fi

repo_root=$(cd "$(dirname "$0")/../.." && pwd)
vps_host=${VPS_HOST:-201.50.112.5}
vps_user=${VPS_USER:-root}
vps_key=${VPS_SSH_KEY:-$HOME/.ssh/replika-vps-ed25519}
ssh_opts=(-i "$vps_key" -o BatchMode=yes -o StrictHostKeyChecking=accept-new)

# Fail closed if caller specifies a non-80 NEXARA_DELAY_MS.
if [[ -n ${NEXARA_DELAY_MS:-} && ${NEXARA_DELAY_MS} != "80" ]]; then
  echo "ERROR: NEXARA_DELAY_MS must be 80 (fixed Nexara protocol invariant)" >&2
  exit 1
fi

work_tmp=$(mktemp -d /tmp/replika-deploy.XXXXXX)
trap 'rm -rf -- "$work_tmp"' EXIT
tarball="$work_tmp/replika-src.tar.gz"

run_local_preflight() {
  echo "==> Running local preflight (no VPS access, no secrets printed) ..."
  for required in \
    "$repo_root/deploy/compose.yml" \
    "$repo_root/deploy/beta/compose.yml" \
    "$repo_root/deploy/beta/compose.models02.yml" \
    "$repo_root/deploy/beta/Caddyfile" \
    "$repo_root/$catalog_file"; do
    if [[ ! -f $required ]]; then
      echo "ERROR: Missing required file: $required" >&2
      exit 1
    fi
  done

  # Validate target catalog offline in a clean environment without secrets.
  local catalog_args=(catalog sync "$repo_root/$catalog_file" --dry-run --offline)
  if [[ $catalog_file == "config/catalog.nexara.yaml" ]]; then
    catalog_args+=(--target-nexara --delay-ms "${NEXARA_DELAY_MS:-80}" --speech-provider nexara)
  fi
  if [[ -f "$repo_root/apps/core/src/cli.ts" ]]; then
    env -i PATH="$PATH" HOME="$HOME" \
      node --conditions=development --import tsx "$repo_root/apps/core/src/cli.ts" "${catalog_args[@]}"
  elif [[ -f "$repo_root/apps/core/dist/src/cli.js" ]]; then
    env -i PATH="$PATH" HOME="$HOME" \
      node "$repo_root/apps/core/dist/src/cli.js" "${catalog_args[@]}"
  else
    echo "ERROR: Admin CLI not found for catalog preflight" >&2
    exit 1
  fi

  # Validate both Compose variants with synthetic fixture values; never print rendered env.
  local digest fixture_env
  digest=$(printf 'a%.0s' {1..64})
  fixture_env="$work_tmp/preflight.env"
  cat > "$fixture_env" <<'ENV'
DOMAIN=example.invalid
POSTGRES_PASSWORD=synthetic-db-password
NODE_SECRET=synthetic-node-secret
JWT_PRIVATE_KEY=synthetic-jwt-key
PROVIDER_OPENROUTER_KEY=synthetic-openrouter
PROVIDER_GETAPI_KEY=synthetic-getapi
REVIEW_WORKER_SECRET=synthetic-review-secret
RAG_EMBEDDING_ENABLED=false
NEXARA_API_KEY=synthetic-nexara-key
NEXARA_DELAY_MS=80
ENV
  chmod 600 "$fixture_env"

  local base_compose=(docker compose -f "$repo_root/deploy/compose.yml" -f "$repo_root/deploy/beta/compose.yml" --env-file "$fixture_env")
  local target_compose=("${base_compose[@]}" -f "$repo_root/deploy/beta/compose.models02.yml")

  env -i PATH="$PATH" HOME="$HOME" \
    BETA_NODE_SHA256="$digest" \
    BETA_CORE_SHA256="$digest" \
    BETA_REVIEW_WORKER_SHA256="$digest" \
    BETA_CADDY_SHA256="$digest" \
    BETA_POSTGRES_SHA256="$digest" \
    BETA_ACME_DIR="$work_tmp/acme" \
    "${base_compose[@]}" config --quiet

  mkdir -p "$work_tmp/nexara-keys" "$work_tmp/nexara-state"

  env -i PATH="$PATH" HOME="$HOME" \
    BETA_NODE_SHA256="$digest" \
    BETA_CORE_SHA256="$digest" \
    BETA_REVIEW_WORKER_SHA256="$digest" \
    BETA_CADDY_SHA256="$digest" \
    BETA_POSTGRES_SHA256="$digest" \
    BETA_ACME_DIR="$work_tmp/acme" \
    NEXARA_KEYS_HOST_DIR="$work_tmp/nexara-keys" \
    NEXARA_STATE_HOST_DIR="$work_tmp/nexara-state" \
    "${target_compose[@]}" config --quiet

  # Verify target overlay accepts NEXARA_API_KEYS_FILE when NEXARA_API_KEY is empty.
  env -i PATH="$PATH" HOME="$HOME" \
    BETA_NODE_SHA256="$digest" \
    BETA_CORE_SHA256="$digest" \
    BETA_REVIEW_WORKER_SHA256="$digest" \
    BETA_CADDY_SHA256="$digest" \
    BETA_POSTGRES_SHA256="$digest" \
    BETA_ACME_DIR="$work_tmp/acme" \
    NEXARA_KEYS_HOST_DIR="$work_tmp/nexara-keys" \
    NEXARA_STATE_HOST_DIR="$work_tmp/nexara-state" \
    NEXARA_API_KEY="" \
    NEXARA_API_KEYS="" \
    NEXARA_API_KEYS_FILE="/run/secrets/nexara/api_keys_nexara" \
    "${target_compose[@]}" config --quiet

  # Verify target overlay renders empty Nexara auth vars cleanly when unset
  # (multi-source fail-closed check runs in remote preflight because Compose v2 evaluates nested :? eagerly).
  env -i PATH="$PATH" HOME="$HOME" \
    BETA_NODE_SHA256="$digest" \
    BETA_CORE_SHA256="$digest" \
    BETA_REVIEW_WORKER_SHA256="$digest" \
    BETA_CADDY_SHA256="$digest" \
    BETA_POSTGRES_SHA256="$digest" \
    BETA_ACME_DIR="$work_tmp/acme" \
    NEXARA_KEYS_HOST_DIR="$work_tmp/nexara-keys" \
    NEXARA_STATE_HOST_DIR="$work_tmp/nexara-state" \
    NEXARA_API_KEY="" \
    NEXARA_API_KEYS="" \
    NEXARA_API_KEYS_FILE="" \
    "${target_compose[@]}" config --quiet
  echo "    compose preflight ok (base + models02 target overlay verified)"
}

pack_and_audit_tarball() {
  echo "==> Packing minimal allowlisted build context from $repo_root ..."
  local config_entries=(
    config/catalog.yaml
    config/catalog.beta-getapi.yaml
    config/catalog.nexara.yaml
    config/catalog.dev.yaml
    config/quick-actions.yaml
  )
  local seen=0
  for entry in "${config_entries[@]}"; do
    [[ $entry == "$catalog_file" ]] && seen=1
  done
  if (( seen == 0 )); then
    config_entries+=("$catalog_file")
  fi

  local deploy_entries=(
    deploy/Dockerfile.core
    deploy/Dockerfile.node
    deploy/Dockerfile.review-worker
    deploy/compose.yml
    deploy/backup.sh
    deploy/lib.sh
    deploy/beta/compose.yml
    deploy/beta/compose.models02.yml
    deploy/beta/Caddyfile
    deploy/beta/monitor.sh
    deploy/beta/alert-telegram.sh
    deploy/beta/health-alert.sh
    deploy/beta/telegram-status-bot.py
  )

  tar -C "$repo_root" -czf "$tarball" \
    --exclude='.git' \
    --exclude='node_modules' \
    --exclude='dist' \
    --exclude='coverage' \
    --exclude='target' \
    --exclude='apps/desktop' \
    --exclude='tools/desktop-shell-spike' \
    --exclude='tools/hh-browser' \
    --exclude='*.wav' \
    --exclude='.env' \
    --exclude='.env.*' \
    --exclude='*.env' \
    --exclude='*.pem' \
    --exclude='*.key' \
    --exclude='*credentials*' \
    --exclude='.aider*' \
    --exclude='reports' \
    --exclude='research_notes' \
    --exclude='./scripts' \
    --exclude='.venv' \
    --exclude='.venv*' \
    --exclude='*benchmark*.json' \
    --exclude='*benchmark*.csv' \
    --exclude='*benchmark*.md' \
    --exclude='*.bak' \
    --exclude='*.rollback.*' \
    package.json package-lock.json tsconfig.json tsconfig.base.json \
    packages/shared apps/core apps/node apps/review-worker apps/hh-worker \
    tools/bundle tools/testclient tools/load proto \
    "${config_entries[@]}" \
    "${deploy_entries[@]}"

  local manifest="$work_tmp/tarball.manifest"
  tar -tzf "$tarball" > "$manifest"

  local bad_entries
  bad_entries=$(grep -E '(^|/)(\.env($|\.)|[^/]+\.env$|\.aider|reports/|research_notes/|\.venv|[^/]+\.(pem|key)$|.*credentials.*|.*benchmark.*\.(json|csv|md)$|.*\.rollback\.)|^scripts/' "$manifest" || true)
  if [[ -n $bad_entries ]]; then
    echo "ERROR: Refusing to package forbidden entries in deploy tarball:" >&2
    printf '%s\n' "$bad_entries" >&2
    exit 1
  fi

  for must_have in \
    "$catalog_file" \
    "deploy/compose.yml" \
    "deploy/beta/compose.yml" \
    "deploy/beta/compose.models02.yml" \
    "deploy/Dockerfile.core" \
    "deploy/Dockerfile.node" \
    "deploy/Dockerfile.review-worker"; do
    if ! grep -Fxq "$must_have" "$manifest"; then
      echo "ERROR: Required file missing from deploy tarball: $must_have" >&2
      exit 1
    fi
  done

  local size_kb file_count
  size_kb=$(du -k "$tarball" | awk '{print $1}')
  file_count=$(wc -l < "$manifest" | tr -d ' ')
  echo "    tarball audit ok (${file_count} entries, ${size_kb} KB, zero forbidden artifacts)"
}

run_local_preflight

if [[ $target != rollback && $target != sync-catalog ]]; then
  pack_and_audit_tarball
fi

if [[ $dry_run == 1 ]]; then
  echo "==> DRY RUN complete (no SSH/SCP executed, VPS untouched)"
  echo "    action=${target} sync_catalog=${sync_catalog} catalog=${catalog_file} allow_active=${allow_active}"
  if [[ $target == rollback ]]; then
    echo "    rollback env_backup=${env_backup:-<latest /etc/replika/beta.env.rollback.*>} catalog_backup=${catalog_backup:-<latest /etc/replika/catalog-backup.*.json>}"
  fi
  exit 0
fi

if [[ $target == rollback ]]; then
  echo "==> Running explicit rollback on ${vps_user}@${vps_host} ..."
  ssh "${ssh_opts[@]}" "${vps_user}@${vps_host}" \
    "ENV_BACKUP='$env_backup' CATALOG_BACKUP='$catalog_backup' ALLOW_ACTIVE='$allow_active' bash -s" <<'REMOTE_ROLLBACK'
set -euo pipefail

if [[ -z ${ENV_BACKUP:-} ]]; then
  ENV_BACKUP=$(ls -1t /etc/replika/beta.env.rollback.* 2>/dev/null | head -n 1 || true)
fi
if [[ -z $ENV_BACKUP || ! -f $ENV_BACKUP ]]; then
  echo "ERROR: No env rollback backup found under /etc/replika/beta.env.rollback.*" >&2
  exit 1
fi

echo "--> Restoring /etc/replika/beta.env from $ENV_BACKUP ..."
cp -p "$ENV_BACKUP" /etc/replika/beta.env
chmod 600 /etc/replika/beta.env

compose_cmd=(docker compose -p replika-beta --env-file /etc/replika/beta.env -f /opt/replika/deploy/compose.yml -f /opt/replika/deploy/beta/compose.yml)
if grep -qE '^SPEECH_PROVIDER=["'"'"']?nexara["'"'"']?[[:space:]]*$' /etc/replika/beta.env; then
  nexara_keys_host_dir=$(grep -E '^NEXARA_KEYS_HOST_DIR=' /etc/replika/beta.env | tail -n 1 | cut -d= -f2- | sed -E 's/^[[:space:]]*["'"'"']?|["'"'"']?[[:space:]]*$//g' || true)
  nexara_keys_host_dir=${nexara_keys_host_dir:-/etc/replika/nexara-keys.d}
  mkdir -p "$nexara_keys_host_dir"
  nexara_state_host_dir=$(grep -E '^NEXARA_STATE_HOST_DIR=' /etc/replika/beta.env | tail -n 1 | cut -d= -f2- | sed -E 's/^[[:space:]]*["'"'"']?|["'"'"']?[[:space:]]*$//g' || true)
  nexara_state_host_dir=${nexara_state_host_dir:-/var/lib/replika/nexara-state}
  install -d -o 1000 -g 1000 -m 700 "$nexara_state_host_dir"
  compose_cmd+=(-f /opt/replika/deploy/beta/compose.models02.yml)
fi

echo "--> Recreating services from restored env ..."
"${compose_cmd[@]}" up -d --no-build core node review-worker

for svc in core node; do
  cname="replika-beta-${svc}-1"
  ok=0
  for _ in $(seq 1 30); do
    st=$(docker inspect -f '{{.State.Health.Status}}' "$cname" 2>/dev/null || echo starting)
    if [[ $st == healthy ]]; then
      echo "    ${cname}: healthy"
      ok=1
      break
    fi
    sleep 2
  done
  if (( ok == 0 )); then
    echo "ERROR: ${cname} failed healthcheck after rollback" >&2
    exit 1
  fi
done

if [[ -z ${CATALOG_BACKUP:-} ]]; then
  CATALOG_BACKUP=$(ls -1t /etc/replika/catalog-backup.*.json 2>/dev/null | head -n 1 || true)
fi
if [[ -n $CATALOG_BACKUP && -f $CATALOG_BACKUP ]]; then
  echo "--> Restoring catalog state from $CATALOG_BACKUP ..."
  tmp_in_container="/tmp/catalog-restore.$$.json"
  docker cp "$CATALOG_BACKUP" "replika-beta-core-1:${tmp_in_container}"
  restore_flags=()
  [[ ${ALLOW_ACTIVE:-0} == 1 ]] && restore_flags+=(--allow-active)
  if ! docker exec replika-beta-core-1 node apps/core/dist/src/cli.js catalog restore "$tmp_in_container" "${restore_flags[@]}"; then
    docker exec replika-beta-core-1 rm -f "$tmp_in_container" || true
    exit 1
  fi
  docker exec replika-beta-core-1 rm -f "$tmp_in_container" || true
else
  echo "--> No catalog backup specified or found; skipped catalog restoration."
fi

echo "==> Rollback succeeded! Active containers:"
docker ps --format "table {{.Names}}\t{{.Image}}\t{{.Status}}"
REMOTE_ROLLBACK
  exit 0
fi

if [[ $target == sync-catalog ]]; then
  echo "==> Running explicit catalog sync (${catalog_file}) on ${vps_user}@${vps_host} ..."
  ssh "${ssh_opts[@]}" "${vps_user}@${vps_host}" \
    "CATALOG_FILE='$catalog_file' ALLOW_ACTIVE='$allow_active' bash -s" <<'REMOTE_SYNC'
set -euo pipefail

python3 - "$CATALOG_FILE" <<'PY'
import os, pathlib, stat, sys
catalog = sys.argv[1]
env = {}
for line in pathlib.Path("/etc/replika/beta.env").read_text().splitlines():
    s = line.strip()
    if not s or s.startswith("#") or "=" not in s:
        continue
    k, v = s.split("=", 1)
    env[k.strip()] = v.strip()
def can_access_as_node(st, need_bits):
    if st.st_uid == 1000:
        return ((st.st_mode >> 6) & need_bits) == need_bits
    if st.st_gid == 1000:
        return ((st.st_mode >> 3) & need_bits) == need_bits
    return (st.st_mode & need_bits) == need_bits
speech_provider = env.get("SPEECH_PROVIDER", "").strip("\"'")
if catalog == "config/catalog.nexara.yaml":
    if speech_provider != "nexara":
        sys.stderr.write("ERROR: SPEECH_PROVIDER in /etc/replika/beta.env must be nexara before syncing catalog.nexara.yaml\n")
        sys.exit(1)
    api_key = env.get("NEXARA_API_KEY", "").strip("\"'")
    api_keys = env.get("NEXARA_API_KEYS", "").strip("\"'")
    keys_file = env.get("NEXARA_API_KEYS_FILE", "").strip("\"'")
    if not (api_key or api_keys or keys_file):
        sys.stderr.write("ERROR: NEXARA_API_KEY, NEXARA_API_KEYS, or NEXARA_API_KEYS_FILE must be set in /etc/replika/beta.env before syncing catalog.nexara.yaml\n")
        sys.exit(1)
    if keys_file.startswith("/run/secrets/nexara/"):
        rel = keys_file[len("/run/secrets/nexara/"):]
        if not rel or ".." in pathlib.PurePosixPath(rel).parts:
            sys.stderr.write("ERROR: Invalid NEXARA_API_KEYS_FILE path under /run/secrets/nexara/\n")
            sys.exit(1)
        host_dir = env.get("NEXARA_KEYS_HOST_DIR", "").strip("\"'") or "/etc/replika/nexara-keys.d"
        host_file = pathlib.Path(host_dir) / rel
        if not host_file.is_file():
            sys.stderr.write(f"ERROR: NEXARA_API_KEYS_FILE host path must be a non-empty regular file: {host_file}\n")
            sys.exit(1)
        dir_st = os.stat(host_dir)
        file_st = os.stat(host_file)
        if not stat.S_ISREG(file_st.st_mode) or file_st.st_size == 0:
            sys.stderr.write(f"ERROR: NEXARA_API_KEYS_FILE host path must be a non-empty regular file: {host_file}\n")
            sys.exit(1)
        if not stat.S_ISDIR(dir_st.st_mode) or not can_access_as_node(dir_st, 0o5) or not can_access_as_node(file_st, 0o4):
            sys.stderr.write(
                f"ERROR: Nexara keys path is not readable by node container (uid 1000). "
                f"Fix with: chown -R 1000:1000 {host_dir} && chmod 700 {host_dir} && chmod 600 {host_file}\n"
            )
            sys.exit(1)
    delay = env.get("NEXARA_DELAY_MS", "").strip("\"'")
    if delay and delay != "80":
        sys.stderr.write("ERROR: NEXARA_DELAY_MS must be 80\n")
        sys.exit(1)
PY

sync_flags=()
if [[ $CATALOG_FILE == "config/catalog.nexara.yaml" ]]; then
  sync_flags+=(--target-nexara --delay-ms 80 --speech-provider nexara)
fi
[[ ${ALLOW_ACTIVE:-0} == 1 ]] && sync_flags+=(--allow-active)

echo "--> Running catalog preflight inside core container ..."
docker exec replika-beta-core-1 node apps/core/dist/src/cli.js catalog sync "$CATALOG_FILE" --dry-run "${sync_flags[@]}"

ts=$(date -u +%Y%m%dT%H%M%SZ)
tmp_backup="/tmp/catalog-backup.${ts}.json"
host_backup="/etc/replika/catalog-backup.${ts}.json"
echo "--> Backing up current catalog and applying explicit sync ..."
docker exec replika-beta-core-1 node apps/core/dist/src/cli.js catalog sync "$CATALOG_FILE" --backup "$tmp_backup" "${sync_flags[@]}"
docker cp "replika-beta-core-1:${tmp_backup}" "$host_backup"
chmod 600 "$host_backup"
docker exec replika-beta-core-1 rm -f "$tmp_backup" || true
echo "==> Catalog sync succeeded (backup saved to $host_backup)"
REMOTE_SYNC
  exit 0
fi

size_kb=$(du -k "$tarball" | awk '{print $1}')
echo "==> Uploading ${size_kb} KB to ${vps_user}@${vps_host} ..."
scp "${ssh_opts[@]}" "$tarball" "${vps_user}@${vps_host}:/tmp/replika-src.tar.gz"

echo "==> Building and deploying (${target}) on VPS with automatic rollback ..."
ssh "${ssh_opts[@]}" "${vps_user}@${vps_host}" \
  "TARGET='$target' SYNC_CATALOG='$sync_catalog' CATALOG_FILE='$catalog_file' ALLOW_ACTIVE='$allow_active' bash -s" <<'REMOTE'
set -euo pipefail

build_dir=$(mktemp -d /tmp/replika-build.XXXXXX)
cleanup() { rm -rf "$build_dir" /tmp/replika-src.tar.gz; }
trap cleanup EXIT

tar -xzf /tmp/replika-src.tar.gz -C "$build_dir"

# Validate /etc/replika/beta.env invariants before touching running containers (never print secrets).
python3 - "$SYNC_CATALOG" "$CATALOG_FILE" <<'PY'
import os, pathlib, stat, sys
sync_catalog = sys.argv[1] == "1"
catalog = sys.argv[2]
env = {}
for line in pathlib.Path("/etc/replika/beta.env").read_text().splitlines():
    s = line.strip()
    if not s or s.startswith("#") or "=" not in s:
        continue
    k, v = s.split("=", 1)
    env[k.strip()] = v.strip()
def can_access_as_node(st, need_bits):
    if st.st_uid == 1000:
        return ((st.st_mode >> 6) & need_bits) == need_bits
    if st.st_gid == 1000:
        return ((st.st_mode >> 3) & need_bits) == need_bits
    return (st.st_mode & need_bits) == need_bits
speech_provider = env.get("SPEECH_PROVIDER", "").strip("\"'")
if speech_provider == "nexara":
    api_key = env.get("NEXARA_API_KEY", "").strip("\"'")
    api_keys = env.get("NEXARA_API_KEYS", "").strip("\"'")
    keys_file = env.get("NEXARA_API_KEYS_FILE", "").strip("\"'")
    if not (api_key or api_keys or keys_file):
        sys.stderr.write("ERROR: SPEECH_PROVIDER=nexara requires non-empty NEXARA_API_KEY, NEXARA_API_KEYS, or NEXARA_API_KEYS_FILE in /etc/replika/beta.env\n")
        sys.exit(1)
    if keys_file.startswith("/run/secrets/nexara/"):
        rel = keys_file[len("/run/secrets/nexara/"):]
        if not rel or ".." in pathlib.PurePosixPath(rel).parts:
            sys.stderr.write("ERROR: Invalid NEXARA_API_KEYS_FILE path under /run/secrets/nexara/\n")
            sys.exit(1)
        host_dir = env.get("NEXARA_KEYS_HOST_DIR", "").strip("\"'") or "/etc/replika/nexara-keys.d"
        host_file = pathlib.Path(host_dir) / rel
        if not host_file.is_file():
            sys.stderr.write(f"ERROR: NEXARA_API_KEYS_FILE host path must be a non-empty regular file: {host_file}\n")
            sys.exit(1)
        dir_st = os.stat(host_dir)
        file_st = os.stat(host_file)
        if not stat.S_ISREG(file_st.st_mode) or file_st.st_size == 0:
            sys.stderr.write(f"ERROR: NEXARA_API_KEYS_FILE host path must be a non-empty regular file: {host_file}\n")
            sys.exit(1)
        if not stat.S_ISDIR(dir_st.st_mode) or not can_access_as_node(dir_st, 0o5) or not can_access_as_node(file_st, 0o4):
            sys.stderr.write(
                f"ERROR: Nexara keys path is not readable by node container (uid 1000). "
                f"Fix with: chown -R 1000:1000 {host_dir} && chmod 700 {host_dir} && chmod 600 {host_file}\n"
            )
            sys.exit(1)
    delay = env.get("NEXARA_DELAY_MS", "").strip("\"'")
    if delay and delay != "80":
        sys.stderr.write("ERROR: NEXARA_DELAY_MS must be 80 in /etc/replika/beta.env\n")
        sys.exit(1)
if sync_catalog and catalog == "config/catalog.nexara.yaml" and speech_provider != "nexara":
    sys.stderr.write("ERROR: --sync-catalog with config/catalog.nexara.yaml requires SPEECH_PROVIDER=nexara in /etc/replika/beta.env\n")
    sys.exit(1)
PY

# Snapshot existing compose/Caddyfile before overwriting so rollback_deploy() can restore them.
deploy_backup_dir="$build_dir/prev-deploy"
mkdir -p "$deploy_backup_dir/beta"
deploy_files=(
  compose.yml
  beta/compose.yml
  beta/compose.models02.yml
  beta/Caddyfile
)
for rel in "${deploy_files[@]}"; do
  if [[ -f "/opt/replika/deploy/${rel}" ]]; then
    cp -p "/opt/replika/deploy/${rel}" "${deploy_backup_dir}/${rel}"
  fi
done

# Sync compose/caddy/ops scripts under /opt/replika/deploy
mkdir -p /var/lib/replika/downloads
chmod 755 /var/lib/replika/downloads
cp -f "$build_dir/deploy/compose.yml" /opt/replika/deploy/compose.yml
cp -f "$build_dir/deploy/backup.sh" /opt/replika/deploy/backup.sh
cp -f "$build_dir/deploy/lib.sh" /opt/replika/deploy/lib.sh
cp -f "$build_dir/deploy/beta/compose.yml" /opt/replika/deploy/beta/compose.yml
cp -f "$build_dir/deploy/beta/compose.models02.yml" /opt/replika/deploy/beta/compose.models02.yml
cp -f "$build_dir/deploy/beta/Caddyfile" /opt/replika/deploy/beta/Caddyfile
cp -f "$build_dir/deploy/beta/monitor.sh" /opt/replika/deploy/beta/monitor.sh
cp -f "$build_dir/deploy/beta/alert-telegram.sh" /opt/replika/deploy/beta/alert-telegram.sh
cp -f "$build_dir/deploy/beta/health-alert.sh" /opt/replika/deploy/beta/health-alert.sh
cp -f "$build_dir/deploy/beta/telegram-status-bot.py" /opt/replika/deploy/beta/telegram-status-bot.py
chmod +x /opt/replika/deploy/backup.sh /opt/replika/deploy/beta/monitor.sh /opt/replika/deploy/beta/alert-telegram.sh /opt/replika/deploy/beta/health-alert.sh /opt/replika/deploy/beta/telegram-status-bot.py
if systemctl is-active --quiet replika-telegram-bot.service 2>/dev/null; then
  systemctl restart replika-telegram-bot.service
fi

new_core=""
new_node=""
new_review_worker=""
if [[ $TARGET == all || $TARGET == core ]]; then
  echo "--> Building replika-core:deploy ..."
  docker build -f "$build_dir/deploy/Dockerfile.core" -t replika-core:deploy "$build_dir"
  new_core=$(docker image inspect replika-core:deploy --format '{{.Id}}' | sed 's/^sha256://')
fi
if [[ $TARGET == all || $TARGET == node ]]; then
  echo "--> Building replika-node:deploy ..."
  docker build -f "$build_dir/deploy/Dockerfile.node" -t replika-node:deploy "$build_dir"
  new_node=$(docker image inspect replika-node:deploy --format '{{.Id}}' | sed 's/^sha256://')
fi
if [[ $TARGET == all || $TARGET == review-worker ]]; then
  echo "--> Building replika-review-worker:deploy ..."
  docker build -f "$build_dir/deploy/Dockerfile.review-worker" -t replika-review-worker:deploy "$build_dir"
  new_review_worker=$(docker image inspect replika-review-worker:deploy --format '{{.Id}}' | sed 's/^sha256://')
fi

ts=$(date -u +%Y%m%dT%H%M%SZ)
backup_env="/etc/replika/beta.env.rollback.${ts}"
cp -p /etc/replika/beta.env "$backup_env"
chmod 600 "$backup_env"

python3 - "$new_core" "$new_node" "$new_review_worker" <<'PY'
import sys, pathlib
new_core, new_node, new_review_worker = sys.argv[1], sys.argv[2], sys.argv[3]
p = pathlib.Path("/etc/replika/beta.env")
lines = p.read_text().splitlines()
updates = {}
if new_core: updates["BETA_CORE_SHA256"] = new_core
if new_node: updates["BETA_NODE_SHA256"] = new_node
if new_review_worker: updates["BETA_REVIEW_WORKER_SHA256"] = new_review_worker
seen = set()
out = []
for line in lines:
    if "=" in line and not line.lstrip().startswith("#"):
        k = line.split("=", 1)[0].strip()
        if k in updates:
            out.append(f"{k}={updates[k]}")
            seen.add(k)
            continue
    out.append(line)
for k, v in updates.items():
    if k not in seen:
        out.append(f"{k}={v}")
p.write_text("\n".join(out) + "\n")
PY
chmod 600 /etc/replika/beta.env

compose_cmd=(docker compose -p replika-beta --env-file /etc/replika/beta.env -f /opt/replika/deploy/compose.yml -f /opt/replika/deploy/beta/compose.yml)
if grep -qE '^SPEECH_PROVIDER=["'"'"']?nexara["'"'"']?[[:space:]]*$' /etc/replika/beta.env; then
  nexara_keys_host_dir=$(grep -E '^NEXARA_KEYS_HOST_DIR=' /etc/replika/beta.env | tail -n 1 | cut -d= -f2- | sed -E 's/^[[:space:]]*["'"'"']?|["'"'"']?[[:space:]]*$//g' || true)
  nexara_keys_host_dir=${nexara_keys_host_dir:-/etc/replika/nexara-keys.d}
  mkdir -p "$nexara_keys_host_dir"
  nexara_state_host_dir=$(grep -E '^NEXARA_STATE_HOST_DIR=' /etc/replika/beta.env | tail -n 1 | cut -d= -f2- | sed -E 's/^[[:space:]]*["'"'"']?|["'"'"']?[[:space:]]*$//g' || true)
  nexara_state_host_dir=${nexara_state_host_dir:-/var/lib/replika/nexara-state}
  install -d -o 1000 -g 1000 -m 700 "$nexara_state_host_dir"
  compose_cmd+=(-f /opt/replika/deploy/beta/compose.models02.yml)
fi

if [[ $ALLOW_ACTIVE -ne 1 ]] && docker ps --format '{{.Names}}' | grep -qx 'replika-beta-core-1'; then
  active_out=$(docker exec replika-beta-core-1 node apps/core/dist/src/cli.js meetings active 2>/dev/null || true)
  if [[ -n "${active_out//[$'\t\r\n ']/}" && "$active_out" != *"No active meetings"* && "$active_out" != "[]" ]]; then
    echo "ERROR: Active meetings detected. Pass --allow-active to force restart." >&2
    exit 1
  fi
fi

services=()
[[ $TARGET == all || $TARGET == core ]] && services+=(core)
[[ $TARGET == all || $TARGET == node ]] && services+=(node)
[[ $TARGET == all || $TARGET == review-worker ]] && services+=(review-worker)

echo "--> Applying compose update for: ${services[*]} ..."
"${compose_cmd[@]}" up -d --no-build "${services[@]}"

check_worker_readiness() {
  docker exec replika-beta-core-1 node -e '
    fetch("http://127.0.0.1:8090/healthz")
      .then(async (r) => {
        if (!r.ok) process.exit(1);
        const body = await r.json().catch(() => null);
        if (!body || body.ok !== true) process.exit(1);
        if (!body.reviewWorker || body.reviewWorker.online !== true || body.reviewWorker.compatible !== true) {
          process.exit(1);
        }
        process.exit(0);
      })
      .catch(() => process.exit(1));
  ' >/dev/null 2>&1
}

wait_healthy() {
  local svc=$1
  local cname="replika-beta-${svc}-1"
  if [[ $svc == review-worker ]]; then
    local last_state="starting"
    for _ in $(seq 1 20); do
      local state
      state=$(docker inspect -f '{{.State.Running}}:{{.State.Restarting}}' "$cname" 2>/dev/null || echo false:false)
      last_state=$state
      if [[ $state == "true:false" ]] && check_worker_readiness; then
        echo "    ${cname}: running and core healthz ready"
        return 0
      fi
      sleep 2
    done
    echo "    ${cname}: FAILED readiness (last state: ${last_state})" >&2
    return 1
  fi
  local st="starting"
  for _ in $(seq 1 30); do
    st=$(docker inspect -f '{{.State.Health.Status}}' "$cname" 2>/dev/null || echo starting)
    if [[ $st == healthy ]]; then
      echo "    ${cname}: healthy"
      return 0
    fi
    sleep 2
  done
  echo "    ${cname}: FAILED healthcheck (last status: ${st:-unknown})" >&2
  return 1
}

rollback_deploy() {
  local catalog_bkp=${1:-}
  echo "!!! Deploy/cutover failed — rolling back /etc/replika/beta.env and deploy files from $backup_env !!!" >&2
  for rel in "${deploy_files[@]}"; do
    if [[ -f "${deploy_backup_dir}/${rel}" ]]; then
      cp -p "${deploy_backup_dir}/${rel}" "/opt/replika/deploy/${rel}"
    else
      rm -f "/opt/replika/deploy/${rel}"
    fi
  done
  cp -p "$backup_env" /etc/replika/beta.env
  chmod 600 /etc/replika/beta.env
  local rb_cmd=(docker compose -p replika-beta --env-file /etc/replika/beta.env -f /opt/replika/deploy/compose.yml -f /opt/replika/deploy/beta/compose.yml)
  if grep -qE '^SPEECH_PROVIDER=["'"'"']?nexara["'"'"']?[[:space:]]*$' /etc/replika/beta.env; then
    local rb_keys_dir rb_state_dir
    rb_keys_dir=$(grep -E '^NEXARA_KEYS_HOST_DIR=' /etc/replika/beta.env | tail -n 1 | cut -d= -f2- | sed -E 's/^[[:space:]]*["'"'"']?|["'"'"']?[[:space:]]*$//g' || true)
    rb_keys_dir=${rb_keys_dir:-/etc/replika/nexara-keys.d}
    mkdir -p "$rb_keys_dir"
    rb_state_dir=$(grep -E '^NEXARA_STATE_HOST_DIR=' /etc/replika/beta.env | tail -n 1 | cut -d= -f2- | sed -E 's/^[[:space:]]*["'"'"']?|["'"'"']?[[:space:]]*$//g' || true)
    rb_state_dir=${rb_state_dir:-/var/lib/replika/nexara-state}
    install -d -o 1000 -g 1000 -m 700 "$rb_state_dir"
    rb_cmd+=(-f /opt/replika/deploy/beta/compose.models02.yml)
  fi
  "${rb_cmd[@]}" up -d --no-build "${services[@]}"
  if [[ -n $catalog_bkp && -f $catalog_bkp ]]; then
    echo "!!! Restoring prior catalog backup from $catalog_bkp !!!" >&2
    local tmp_restore="/tmp/catalog-restore.$$.json"
    docker cp "$catalog_bkp" "replika-beta-core-1:${tmp_restore}" || true
    local rb_flags=()
    [[ ${ALLOW_ACTIVE:-0} == 1 ]] && rb_flags+=(--allow-active)
    docker exec replika-beta-core-1 node apps/core/dist/src/cli.js catalog restore "$tmp_restore" "${rb_flags[@]}" || true
    docker exec replika-beta-core-1 rm -f "$tmp_restore" || true
  fi
}

failed=0
for svc in "${services[@]}"; do
  wait_healthy "$svc" || failed=1
done

if (( failed != 0 )); then
  rollback_deploy
  exit 1
fi

if [[ ${SYNC_CATALOG:-0} == 1 ]]; then
  sync_flags=()
  if [[ $CATALOG_FILE == "config/catalog.nexara.yaml" ]]; then
    sync_flags+=(--target-nexara --delay-ms 80 --speech-provider nexara)
  fi
  [[ ${ALLOW_ACTIVE:-0} == 1 ]] && sync_flags+=(--allow-active)

  tmp_backup="/tmp/catalog-backup.${ts}.json"
  host_backup="/etc/replika/catalog-backup.${ts}.json"

  echo "--> Running explicit target catalog preflight (${CATALOG_FILE}) ..."
  if ! docker exec replika-beta-core-1 node apps/core/dist/src/cli.js catalog sync "$CATALOG_FILE" --dry-run "${sync_flags[@]}"; then
    rollback_deploy
    exit 1
  fi

  echo "--> Backing up prior catalog and synchronizing ${CATALOG_FILE} ..."
  if ! docker exec replika-beta-core-1 node apps/core/dist/src/cli.js catalog sync "$CATALOG_FILE" --backup "$tmp_backup" "${sync_flags[@]}"; then
    if docker cp "replika-beta-core-1:${tmp_backup}" "$host_backup" 2>/dev/null; then
      chmod 600 "$host_backup"
      docker exec replika-beta-core-1 rm -f "$tmp_backup" || true
      rollback_deploy "$host_backup"
    else
      rollback_deploy
    fi
    exit 1
  fi
  docker cp "replika-beta-core-1:${tmp_backup}" "$host_backup"
  chmod 600 "$host_backup"
  docker exec replika-beta-core-1 rm -f "$tmp_backup" || true
  echo "    catalog sync ok (backup saved to $host_backup)"
fi

echo "==> Deploy succeeded! Active containers:"
docker ps --format "table {{.Names}}\t{{.Image}}\t{{.Status}}"
REMOTE
