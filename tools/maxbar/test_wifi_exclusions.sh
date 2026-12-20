#!/bin/bash
# Checks the Wi-Fi exclusion, handoff and saved-network join logic with synthetic
# names only (no radio, no join).
# Usage: ./test_wifi_exclusions.sh [path-to-WiFiExclusions.swift] [path-to-WiFiHandoff.swift]
#        Each argument is the file to check; a mutated copy can be passed so CI can
#        prove the checks fail on broken code.
set -euo pipefail
# Resolve the arguments before changing folder, so a path relative to the caller
# still points at the right file.
abspath() { (cd "$(dirname "$1")" && printf '%s/%s\n' "$(pwd)" "$(basename "$1")"); }
EXCLUSIONS="${1:+$(abspath "$1")}"
HANDOFF="${2:+$(abspath "$2")}"
cd "$(dirname "$0")"
EXCLUSIONS="${EXCLUSIONS:-WiFiExclusions.swift}"
HANDOFF="${HANDOFF:-WiFiHandoff.swift}"
OUT="$(mktemp -d "${TMPDIR:-/tmp}/maxbar-wifi.XXXXXXXX")"
trap 'rm -rf "$OUT"' EXIT
cp "$EXCLUSIONS" "$OUT/WiFiExclusions.swift"
cp "$HANDOFF" "$OUT/WiFiHandoff.swift"
cp test_wifi_exclusions_main.swift "$OUT/main.swift"
swiftc -swift-version 6 -o "$OUT/t" "$OUT/WiFiExclusions.swift" "$OUT/WiFiHandoff.swift" "$OUT/main.swift"
"$OUT/t"
