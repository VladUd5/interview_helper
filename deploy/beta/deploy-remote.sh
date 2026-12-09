#!/usr/bin/env bash
# Reproducible remote deploy to the beta VPS:
# uploads a minimal source tarball (~550 KB), builds core/node on the VPS,
# updates /etc/replika/beta.env, waits for healthchecks, and rolls back on failure.
#
# Usage: deploy/beta/deploy-remote.sh [all|core|node|review-worker]
set -euo pipefail

target=${1:-all}
case $target in
  all|core|node|review-worker) ;;
  *) echo 'Usage: deploy-remote.sh [all|core|node|review-worker]' >&2; exit 2 ;;
esac

repo_root=$(cd "$(dirname "$0")/../.." && pwd)
vps_host=${VPS_HOST:-201.50.112.5}
vps_user=${VPS_USER:-root}
vps_key=${VPS_SSH_KEY:-$HOME/.ssh/replika-vps-ed25519}
ssh_opts=(-i "$vps_key" -o BatchMode=yes -o StrictHostKeyChecking=accept-new)

echo "==> Packing minimal build context from $repo_root ..."
tarball=$(mktemp /tmp/replika-deploy.XXXXXX.tar.gz)
trap 'rm -f "$tarball"' EXIT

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
  --exclude='deploy/beta/.env' \
  --exclude='.env' \
  package.json package-lock.json tsconfig.json tsconfig.base.json \
  packages/shared apps/core apps/node apps/review-worker \
  tools/bundle tools/testclient tools/load proto config deploy

size_kb=$(du -k "$tarball" | awk '{print $1}')
echo "==> Uploading ${size_kb} KB to ${vps_user}@${vps_host} ..."
scp "${ssh_opts[@]}" "$tarball" "${vps_user}@${vps_host}:/tmp/replika-src.tar.gz"

echo "==> Building and deploying (${target}) on VPS with automatic rollback ..."
ssh "${ssh_opts[@]}" "${vps_user}@${vps_host}" "TARGET='$target' bash -s" <<'REMOTE'
set -euo pipefail

build_dir=$(mktemp -d /tmp/replika-build.XXXXXX)
cleanup() { rm -rf "$build_dir" /tmp/replika-src.tar.gz; }
trap cleanup EXIT

tar -xzf /tmp/replika-src.tar.gz -C "$build_dir"

# Sync compose/caddy/ops scripts under /opt/replika/deploy
cp -f "$build_dir/deploy/compose.yml" /opt/replika/deploy/compose.yml
cp -f "$build_dir/deploy/backup.sh" /opt/replika/deploy/backup.sh
cp -f "$build_dir/deploy/lib.sh" /opt/replika/deploy/lib.sh
cp -f "$build_dir/deploy/beta/compose.yml" /opt/replika/deploy/beta/compose.yml
cp -f "$build_dir/deploy/beta/compose.models02.yml" /opt/replika/deploy/beta/compose.models02.yml
cp -f "$build_dir/deploy/beta/Caddyfile" /opt/replika/deploy/beta/Caddyfile
cp -f "$build_dir/deploy/beta/monitor.sh" /opt/replika/deploy/beta/monitor.sh
cp -f "$build_dir/deploy/beta/alert-telegram.sh" /opt/replika/deploy/beta/alert-telegram.sh
chmod +x /opt/replika/deploy/backup.sh /opt/replika/deploy/beta/monitor.sh /opt/replika/deploy/beta/alert-telegram.sh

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

backup_env="/etc/replika/beta.env.rollback.$(date -u +%Y%m%dT%H%M%SZ)"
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
if grep -qE '^SPEECH_PROVIDER=nexara$' /etc/replika/beta.env; then
  compose_cmd+=(-f /opt/replika/deploy/beta/compose.models02.yml)
fi

services=()
[[ $TARGET == all || $TARGET == core ]] && services+=(core)
[[ $TARGET == all || $TARGET == node ]] && services+=(node)
[[ $TARGET == all || $TARGET == review-worker ]] && services+=(review-worker)

echo "--> Applying compose update for: ${services[*]} ..."
"${compose_cmd[@]}" up -d --no-build "${services[@]}"

wait_healthy() {
  local svc=$1
  local cname="replika-beta-${svc}-1"
  if [[ $svc == review-worker ]]; then
    sleep 3
    local running
    running=$(docker inspect -f '{{.State.Running}}' "$cname" 2>/dev/null || echo false)
    if [[ $running == true ]]; then
      echo "    ${cname}: running"
      return 0
    fi
    echo "    ${cname}: FAILED startup (running: ${running})" >&2
    return 1
  fi
  for _ in $(seq 1 30); do
    local st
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

failed=0
for svc in "${services[@]}"; do
  wait_healthy "$svc" || failed=1
done

if (( failed != 0 )); then
  echo "!!! Healthcheck failed — rolling back /etc/replika/beta.env from $backup_env !!!" >&2
  cp -p "$backup_env" /etc/replika/beta.env
  chmod 600 /etc/replika/beta.env
  "${compose_cmd[@]}" up -d --no-build "${services[@]}"
  exit 1
fi

echo "==> Deploy succeeded! Active containers:"
docker ps --format "table {{.Names}}\t{{.Image}}\t{{.Status}}"
REMOTE
