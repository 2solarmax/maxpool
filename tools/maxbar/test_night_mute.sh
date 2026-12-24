#!/bin/bash
# Checks the night mute rules with synthetic outputs only (no real sound output is changed).
# Usage: ./test_night_mute.sh [path-to-NightMute.swift]
#        Pass a mutated copy to prove the checks fail on broken code.
set -euo pipefail
abspath() { (cd "$(dirname "$1")" && printf '%s/%s\n' "$(pwd)" "$(basename "$1")"); }
SRC="${1:+$(abspath "$1")}"
cd "$(dirname "$0")"
SRC="${SRC:-NightMute.swift}"
OUT="$(mktemp -d "${TMPDIR:-/tmp}/maxbar-night.XXXXXXXX")"
trap 'rm -rf "$OUT"' EXIT
cp "$SRC" "$OUT/NightMute.swift"
cp test_night_mute_main.swift "$OUT/main.swift"
swiftc -swift-version 6 -o "$OUT/t" "$OUT/NightMute.swift" "$OUT/main.swift" -framework CoreAudio
"$OUT/t"
