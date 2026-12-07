#!/usr/bin/env bash
# Builds the simulation as WebAssembly for the web server and client (work board MRK-46).
#
#   WASI_SDK=/path/to/wasi-sdk-25.0-x86_64-linux core/wasm/build.sh
#
# Needs wasi-sdk 25 or later (https://github.com/WebAssembly/wasi-sdk/releases): clang with
# a WASI libc and libc++. Writes web/server/murks.wasm (the server also serves it to browsers).
set -euo pipefail
cd "$(dirname "$0")/../.."

WASI_SDK="${WASI_SDK:-/opt/wasi-sdk}"
CXX="$WASI_SDK/bin/clang++"
if [ ! -x "$CXX" ]; then
    echo "wasi-sdk not found at $WASI_SDK (set WASI_SDK)" >&2
    exit 1
fi

OUT=build-wasm
mkdir -p "$OUT"
FLAGS=(-O2 -std=c++17 -fno-exceptions -Icore/include --sysroot="$WASI_SDK/share/wasi-sysroot" --target=wasm32-wasip1)

objs=()
for src in core/src/*.cpp core/wasm/murks_api.cpp; do
    obj="$OUT/$(basename "${src%.cpp}").o"
    if [ ! -f "$obj" ] || [ "$src" -nt "$obj" ] || [ -n "$(find core/include -newer "$obj" -print -quit)" ]; then
        echo "  $src"
        "$CXX" "${FLAGS[@]}" -c "$src" -o "$obj" &
    fi
    objs+=("$obj")
done
wait

# Reactor: no main; the host calls _initialize once, then the mk_* exports.
"$CXX" "${FLAGS[@]}" -mexec-model=reactor "${objs[@]}" -o web/server/murks.wasm \
    -Wl,-z,stack-size=8388608 -Wl,--max-memory=2147483648 -Wl,--strip-debug
ls -la web/server/murks.wasm
