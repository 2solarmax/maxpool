#!/bin/bash
# Checks the Wi-Fi exclusion, handoff and saved-network join logic with synthetic
# names only (no radio, no join).
# Usage: ./test_wifi_exclusions.sh [path-to-WiFiExclusions.swift] [path-to-WiFiHandoff.swift]
#        Each argument is the file to check; a mutated copy can be passed so CI can
#        prove the checks fail on broken code.
set -euo pipefail
cd "$(dirname "$0")"
EXCLUSIONS="${1:-WiFiExclusions.swift}"
HANDOFF="${2:-WiFiHandoff.swift}"
OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT
cp "$EXCLUSIONS" "$OUT/WiFiExclusions.swift"
cp "$HANDOFF" "$OUT/WiFiHandoff.swift"
cp test_wifi_exclusions_main.swift "$OUT/main.swift"
swiftc -swift-version 6 -o "$OUT/t" "$OUT/WiFiExclusions.swift" "$OUT/WiFiHandoff.swift" "$OUT/main.swift"
"$OUT/t"
