#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
mkdir -p web-build
node ../../node_modules/typescript/bin/tsc --ignoreConfig --strict --target ES2022 --module ES2022 \
  --outDir web-build frontend/main.ts
cp frontend/index.html frontend/style.css web-build/
