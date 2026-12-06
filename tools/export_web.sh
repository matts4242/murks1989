#!/usr/bin/env bash
# Exports the game for the web into build/web/ (index.html and its files). Needs Godot 4.5-stable
# on the PATH as `godot` (or GODOT=/path/to/godot) and fetches the official web export templates
# once (only the web ones are kept). The extension's WebAssembly build is committed in game/bin/
# (rebuild it with tools/build_web.sh after a change to core/ or extension/).
#
#   tools/export_web.sh            # then serve build/web/ over HTTP, e.g.
#   python3 -m http.server -d build/web 8000   # and open http://localhost:8000
set -euo pipefail
cd "$(dirname "$0")/.."
GODOT="${GODOT:-godot}"
VERSION=4.5-stable
TEMPLATES="${XDG_DATA_HOME:-$HOME/.local/share}/godot/export_templates/4.5.stable"
if [ ! -f "$TEMPLATES/web_dlink_nothreads_release.zip" ]; then
    mkdir -p "$TEMPLATES"
    tmp="$(mktemp -d)"
    curl -fL -o "$tmp/templates.tpz" "https://github.com/godotengine/godot/releases/download/$VERSION/Godot_v${VERSION}_export_templates.tpz"
    unzip -o -j -q "$tmp/templates.tpz" "templates/web_*" "templates/version.txt" -d "$TEMPLATES"
    rm -rf "$tmp"
fi
"$GODOT" --headless --path game --import >/dev/null 2>&1 || true
mkdir -p build/web
"$GODOT" --headless --path game --export-release "Web" ../build/web/index.html
ls -la build/web
