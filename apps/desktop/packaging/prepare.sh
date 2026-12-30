#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

if [[ "${1:-}" == --commercial && ( "$(uname -s)" != Linux || "$(uname -m)" != x86_64 ) ]]; then
  echo "Commercial packages require a native Linux x64 host." >&2
  exit 1
fi
mkdir -p web-build/fonts packaging/resources/camera-worker
install -m 644 camera-worker/*.py packaging/resources/camera-worker/
node ../../node_modules/typescript/bin/tsc -p frontend/tsconfig.json
cp frontend/{index.html,style.css,guide.css,onboarding.css,mascot.png} web-build/
cp frontend/fonts/*.woff2 web-build/fonts/
cp ../../node_modules/katex/dist/katex.min.js web-build/katex.min.js
cp ../../node_modules/katex/dist/katex.min.css web-build/katex.min.css
cp ../../node_modules/katex/dist/fonts/*.woff2 web-build/fonts/
if [[ "$(uname -s)" == Linux ]]; then
  library_dir=$(pkg-config --variable=libdir display-affinity)
  install -m 755 "$library_dir/libdisplay-affinity.so.1" packaging/resources/libdisplay-affinity.so.1
  read -r -a flags <<< "$(pkg-config --cflags --libs display-affinity x11 xext)"
  "${CC:-cc}" -O2 -Wall -Wextra -Werror platform/linux/protection.c \
    -o packaging/resources/replika-protection "${flags[@]}" -Wl,-rpath,'$ORIGIN'
  read -r -a shot_flags <<< "$(pkg-config --cflags --libs x11 libpng)"
  "${CC:-cc}" -std=c11 -O2 -Wall -Wextra -Werror platform/linux/screenshot.c \
    -o packaging/resources/replika-snapshot "${shot_flags[@]}"
  install -m 755 packaging/setup-v4l2loopback.sh packaging/resources/setup-v4l2loopback.sh
fi
node runtime/build.mjs "$@"
