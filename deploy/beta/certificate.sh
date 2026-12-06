#!/usr/bin/env bash
# Host-side Certbot workflow. No Docker image is built or restarted here.
set -euo pipefail
beta_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ip=201.50.112.5
domain=ghosttalk.tech
acme_dir=${BETA_ACME_DIR:-/var/lib/replika/acme}
webroot="$acme_dir/webroot"
production="$acme_dir/production"
lineage="$production/config/live/$ip"
domain_lineage="$production/config/live/$domain"
staging_server=https://acme-staging-v02.api.letsencrypt.org/directory
production_server=https://acme-v02.api.letsencrypt.org/directory
compose=(docker compose -p replika-beta -f "$beta_dir/../compose.yml" -f "$beta_dir/compose.yml" --env-file /etc/replika/beta.env)
export BETA_ACME_DIR="$acme_dir"

reload_certificate() {
  local hash_file="$production/caddy-loaded.sha256" current
  current=$(
    for certificate in "$lineage/fullchain.pem" "$domain_lineage/fullchain.pem"; do
      if [[ -s $certificate ]]; then sha256sum "$certificate"; else printf '%s missing\n' "$certificate"; fi
    done | sha256sum
  )
  if [[ -f $hash_file && $(< "$hash_file") == "$current" ]]; then
    return
  fi
  "${compose[@]}" exec -T proxy caddy reload --force --config /etc/caddy/Caddyfile --adapter caddyfile
  printf '%s\n' "$current" > "$hash_file"
}

case ${1:-} in
  reload-from-hook)
    # Certbot calls the hook while the parent owns the lock.
    case ${RENEWED_LINEAGE:-} in
      "$lineage"|"$domain_lineage") ;;
      *) exit 0 ;;
    esac
    reload_certificate
    exit
    ;;
  prepare|renew)
    [[ $# == 1 ]] || exit 2
    ;;
  staging|production|domain-staging|domain-production)
    if [[ $# != 2 ]]; then
      printf 'Usage: %s %s {ACME_CONTACT_EMAIL|--register-unsafely-without-email}\n' "$0" "$1" >&2
      exit 2
    fi
    case $2 in
      --register-unsafely-without-email) account_args=("$2") ;;
      *@*) account_args=(--email "$2") ;;
      *) printf '%s\n' 'Specify an email address or explicitly opt out of ACME email.' >&2; exit 2 ;;
    esac
    ;;
  *)
    printf 'Usage: %s {prepare|staging CONTACT|production CONTACT|renew}\n' "$0" >&2
    exit 2
    ;;
esac

# Create bind sources before starting the proxy. Certbot retains production account
# keys outside the live/archive mounts. The staging tree is never mounted.
umask 077
mkdir -p -- "$webroot" "$production/config/live" "$production/config/archive"
if [[ $1 == prepare ]]; then
  exit
fi

version=$(certbot --version)
if [[ ! $version =~ ^certbot[[:space:]]+([0-9]+)\.([0-9]+) ]] || \
  (( 10#${BASH_REMATCH[1]} < 5 || (10#${BASH_REMATCH[1]} == 5 && 10#${BASH_REMATCH[2]} < 4) )); then
  printf 'Certbot 5.4 or newer is required for IP certificates. Found: %s\n' "$version" >&2
  exit 1
fi

exec 9>"$acme_dir/certificate.lock"
flock -x 9

state=$production
server=$production_server
if [[ $1 == staging || $1 == domain-staging ]]; then
  state="$acme_dir/staging"
  server=$staging_server
fi
certbot_args=(--config /dev/null --config-dir "$state/config" --work-dir "$state/work" --logs-dir "$state/logs"
  --non-interactive --no-directory-hooks)

case $1 in
  staging|production)
    if [[ $1 == production && ! -s $acme_dir/staging/config/live/$ip/fullchain.pem ]]; then
      printf '%s\n' 'Obtain the staging certificate before requesting production issuance.' >&2
      exit 1
    fi
    certbot certonly "${certbot_args[@]}" --cert-name "$ip" --webroot --webroot-path "$webroot" \
      --preferred-profile shortlived --ip-address "$ip" --agree-tos "${account_args[@]}" \
      --keep-until-expiring --server "$server"
    ;;
  domain-staging|domain-production)
    if [[ $1 == domain-production && ! -s $acme_dir/staging/config/live/$domain/fullchain.pem ]]; then
      printf '%s\n' 'Obtain the domain staging certificate before requesting production issuance.' >&2
      exit 1
    fi
    certbot certonly "${certbot_args[@]}" --cert-name "$domain" --webroot --webroot-path "$webroot" \
      --domains "$domain" --domains "www.$domain" --agree-tos "${account_args[@]}" \
      --keep-until-expiring --server "$server"
    ;;
  renew)
    # Certbot can report a successful renewal even if the hook failed. Retry an
    # unapplied certificate now (and on the next run if reloading still fails).
    printf -v deploy_hook '%q reload-from-hook' "$beta_dir/certificate.sh"
    certbot renew --config /dev/null --config-dir "$production/config" --work-dir "$production/work" \
      --logs-dir "$production/logs" --non-interactive --no-directory-hooks --deploy-hook "$deploy_hook"
    reload_certificate
    ;;
esac
