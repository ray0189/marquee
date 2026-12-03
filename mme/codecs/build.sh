#!/usr/bin/env bash
# Rebuilds MME's on-demand FFmpeg (libav.js) modules from source and copies them into the SDK.
#
#   mme/codecs/build.sh            # all four modules
#   mme/codecs/build.sh mme-audio  # one module
#
# Needs: git, make, node, python3, meson + ninja (for dav1d), ~2 GB free. Downloads Emscripten 6.0.5, libav.js
# v6.11.9.0.2 (which fetches FFmpeg 9.0.2, dav1d 1.5.4, zlib) into .build/ (git-ignored).
# Licences: FFmpeg LGPL-2.1+ (built without --enable-gpl / --enable-nonfree), dav1d BSD-2-Clause, zlib Zlib,
# libav.js ISC + LGPL wrapper. See mme/sdk/THIRD_PARTY_LICENSES.md.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
build="$root/.build"
EMSDK_VERSION=6.0.5
LIBAVJS_TAG=v6.11.9.0.2
V=6.11.9.0.2
variants=("${@:-mme-demux mme-audio mme-video-legacy mme-video-modern}")
[ $# -eq 0 ] && variants=(mme-demux mme-audio mme-video-legacy mme-video-modern)
mkdir -p "$build"
cd "$build"
[ -d emsdk ] || git clone -q --depth 1 https://github.com/emscripten-core/emsdk.git
(cd emsdk && ./emsdk install "$EMSDK_VERSION" >/dev/null && ./emsdk activate "$EMSDK_VERSION" >/dev/null)
# shellcheck disable=SC1091
source emsdk/emsdk_env.sh >/dev/null 2>&1
if [ ! -d libav.js ]; then
  git clone -q --depth 1 --branch "$LIBAVJS_TAG" https://github.com/Yahweasel/libav.js.git
  (cd libav.js && git apply "$here/libav.js-mme.patch")
fi
cd libav.js
for v in "${variants[@]}"; do
  (cd configs && node ./mkconfig.js "$v" "$(cat "$here/$v.json")")
  make -j"$(getconf _NPROCESSORS_ONLN)" "dist/libav-$V-$v.mjs" "dist/libav-$V-$v.wasm.mjs"
  cp "dist/libav-$V-$v.wasm.mjs" "dist/libav-$V-$v.wasm.wasm" "$root/mme/sdk/src/codecs/libav/"
done
cp "dist/libav-$V-mme-demux.mjs" "$root/mme/sdk/src/codecs/libav/libav.mjs"
echo "done: $(ls "$root/mme/sdk/src/codecs/libav" | tr '\n' ' ')"
