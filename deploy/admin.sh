#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/lib.sh"
exec "${compose[@]}" exec -T core node apps/core/dist/src/cli.js "$@"
