#!/usr/bin/env bash
set -euo pipefail
beta_dir=$(cd "$(dirname "$0")" && pwd)

readonly disk_limit=80
readonly backup_age_limit=$((26 * 60 * 60))
readonly tls_expiry_limit=$((48 * 60 * 60))
failed=0

case ${1:-} in
  host|external) [[ $# == 1 ]] || { echo 'Usage: monitor.sh host|external' >&2; exit 2; } ;;
  *) echo 'Usage: monitor.sh host|external' >&2; exit 2 ;;
esac
if [[ -n ${BETA_ALERT_COMMAND:-} && ( $BETA_ALERT_COMMAND != /* || ! -x $BETA_ALERT_COMMAND || ! -f $BETA_ALERT_COMMAND ) ]]; then
  echo 'BETA_ALERT_COMMAND must name an executable file by absolute path.' >&2
  exit 2
fi

alert() {
  local code=$1 message=$2
  failed=1
  printf '%s: %s\n' "$code" "$message" >&2
  if [[ -n ${BETA_ALERT_COMMAND:-} ]] && ! timeout 15s "$BETA_ALERT_COMMAND" "$code" "$message" >/dev/null 2>&1; then
    echo 'Configured beta alert command failed.' >&2
  fi
}

check_disk() {
  local path usage
  local -a paths
  IFS=: read -r -a paths <<< "${BETA_MONITOR_DISK_PATHS:-/:/var/lib/docker}"
  for path in "${paths[@]}"; do
    if [[ $path != /* ]] || ! usage=$(df --output=pcent -- "$path" 2>/dev/null | awk 'NR == 2 { sub(/%$/, "", $1); print $1 }') ||
       [[ ! $usage =~ ^[0-9]+$ ]]; then
      alert disk-check-failed 'Could not read usage on a monitored filesystem.'
    elif (( 10#$usage > disk_limit )); then
      alert disk-high 'Disk usage exceeds 80% on a monitored filesystem.'
    fi
  done
}

check_backup() {
  if [[ ${BETA_BACKUP_MODE:-offsite} == local ]]; then
    local backup_dir=${BETA_LOCAL_BACKUP_DIR:-/var/backups/replika}
    local latest timestamp now
    latest=$(find "$backup_dir" -maxdepth 1 -type f -name 'ia-backup-*.tar.gz' -printf '%T@ %p\n' 2>/dev/null | sort -nr | head -n 1 || true)
    if [[ -z $latest ]]; then
      alert backup-stale 'No local beta backup archive is present.'
      return
    fi
    timestamp=${latest%%.*}
    now=$(date -u +%s)
    if [[ ! $timestamp =~ ^[0-9]+$ ]] || (( timestamp > now )); then
      alert backup-check-failed 'Could not validate the latest local beta backup timestamp.'
    elif (( now - timestamp > backup_age_limit )); then
      alert backup-stale 'The latest local beta backup is more than 26 hours old.'
    fi
    return
  fi
  source "$beta_dir/backup-common.sh"
  local metadata timestamp now
  if ! check_backup_config >&2 || ! metadata=$(latest_backup_snapshot); then
    alert backup-check-failed 'Could not query the encrypted offsite backup repository.'
  elif [[ -z $metadata ]]; then
    alert backup-stale 'No beta backup is present in the offsite repository.'
  else
    timestamp=${metadata##* }
    now=$(date -u +%s)
    if (( timestamp > now )); then
      alert backup-check-failed 'The latest offsite beta backup timestamp is in the future.'
    elif (( now - timestamp > backup_age_limit )); then
      alert backup-stale 'The latest offsite beta backup is more than 26 hours old.'
    fi
  fi
}

check_docker() {
  [[ ${BETA_MONITOR_DOCKER:-0} == 1 ]] || return 0
  local project=${BETA_COMPOSE_PROJECT:-replika-beta}
  local svc cname state health
  for svc in db core node review-worker proxy; do
    cname="${project}-${svc}-1"
    state=$(docker inspect -f '{{.State.Status}}' "$cname" 2>/dev/null || echo missing)
    health=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$cname" 2>/dev/null || echo missing)
    if [[ $state != running ]]; then
      alert "container-${svc}-down" "Container ${cname} is not running (status: ${state})."
    elif [[ $health != healthy && $health != none ]]; then
      alert "container-${svc}-unhealthy" "Container ${cname} health is ${health}."
    fi
  done
}

check_external() {
  local ip=${BETA_MONITOR_IP:-201.50.112.5}
  local domain=${BETA_MONITOR_DOMAIN:-}
  local status certificate
  if ! python3 -c 'from ipaddress import IPv4Address; import sys; IPv4Address(sys.argv[1])' "$ip" 2>/dev/null; then
    alert probe-config-invalid 'BETA_MONITOR_IP must be a literal IPv4 address.'
    return
  fi
  # Ignore curlrc and proxies: verify the public endpoint itself with standard TLS validation.
  if ! status=$(curl -q --noproxy '*' --proto '=https' --silent --connect-timeout 10 --max-time 20 \
      --retry 1 --retry-delay 1 --output /dev/null --write-out '%{http_code}' "https://$ip/api/v1/audio/capabilities" 2>/dev/null) ||
     [[ $status != 200 ]]; then
    alert https-unavailable 'The public beta HTTPS capabilities endpoint did not return HTTP 200 over trusted TLS.'
  fi
  if ! certificate=$(timeout 15s openssl s_client -connect "$ip:443" -noservername \
      -verify_ip "$ip" -verify_return_error </dev/null 2>/dev/null |
      openssl x509 -outform PEM 2>/dev/null); then
    alert tls-unavailable 'Could not verify the certificate served by the public beta IP.'
  elif ! openssl x509 -noout -checkend "$tls_expiry_limit" <<< "$certificate" >/dev/null 2>&1; then
    alert tls-expiring 'The public beta TLS certificate expires in less than 48 hours.'
  fi
  if [[ -n $domain ]]; then
    if ! status=$(curl -q --noproxy '*' --proto '=https' --silent --connect-timeout 10 --max-time 20 \
        --retry 1 --retry-delay 1 --output /dev/null --write-out '%{http_code}' "https://$domain/cabinet/" 2>/dev/null) ||
       [[ $status != 200 ]]; then
      alert domain-https-unavailable "The domain endpoint https://${domain}/cabinet/ did not return HTTP 200."
    fi
    if ! status=$(curl -q --noproxy '*' --proto '=https' --silent --connect-timeout 10 --max-time 20 \
        --retry 1 --retry-delay 1 --output /dev/null --write-out '%{http_code}' "https://$domain/" 2>/dev/null) ||
       [[ $status != 200 ]]; then
      alert domain-site-unavailable "The domain endpoint https://${domain}/ did not return HTTP 200."
    fi
    if ! status=$(curl -q --noproxy '*' --proto '=https' --silent --connect-timeout 10 --max-time 20 \
        --retry 1 --retry-delay 1 --output /dev/null --write-out '%{http_code}' "https://$domain/api/public/status" 2>/dev/null) ||
       [[ $status != 200 ]]; then
      alert domain-status-unavailable "The domain endpoint https://${domain}/api/public/status did not return HTTP 200."
    fi
    if ! status=$(curl -q --noproxy '*' --proto '=https' --silent --connect-timeout 10 --max-time 20 \
        --retry 1 --retry-delay 1 --output /dev/null --write-out '%{http_code}' "https://$domain/api/public/desktop/latest" 2>/dev/null) ||
       [[ $status != 200 ]]; then
      alert domain-desktop-latest-unavailable "The domain endpoint https://${domain}/api/public/desktop/latest did not return HTTP 200."
    fi
    if ! certificate=$(timeout 15s openssl s_client -connect "$domain:443" -servername "$domain" \
        -verify_hostname "$domain" -verify_return_error </dev/null 2>/dev/null |
        openssl x509 -outform PEM 2>/dev/null); then
      alert domain-tls-unavailable "Could not verify the TLS certificate for ${domain}."
    elif ! openssl x509 -noout -checkend "$tls_expiry_limit" <<< "$certificate" >/dev/null 2>&1; then
      alert domain-tls-expiring "The TLS certificate for ${domain} expires in less than 48 hours."
    fi
  fi
}

case $1 in
  host) check_disk; check_backup; check_docker ;;
  external) check_external ;;
esac
exit "$failed"
