#!/usr/bin/env bash
# Builds the Murks GDExtension for the web (WebAssembly, single-threaded) into
# game/bin/libmurks.web.template_release.wasm32.nothreads.wasm.
#
# It must be built with the Emscripten version Godot's 4.5-stable web templates were built with
# (4.0.10; the engine prints it in the browser console as "Build configuration: Emscripten ..."),
# or the extension may not load. This script installs that version into ./emsdk if missing.
#
#   tools/build_web.sh
set -euo pipefail
cd "$(dirname "$0")/.."
EM_VERSION=4.0.10
EMSDK_DIR="${EMSDK_DIR:-$PWD/emsdk}"
if [ ! -d "$EMSDK_DIR" ]; then
    git clone --depth 1 https://github.com/emscripten-core/emsdk.git "$EMSDK_DIR"
fi
"$EMSDK_DIR/emsdk" install "$EM_VERSION"
"$EMSDK_DIR/emsdk" activate "$EM_VERSION" >/dev/null
# shellcheck disable=SC1091
source "$EMSDK_DIR/emsdk_env.sh" >/dev/null
scons -j"$(nproc)" platform=web target=template_release threads=no
ls -la game/bin/libmurks.web.template_release.wasm32.nothreads.wasm
