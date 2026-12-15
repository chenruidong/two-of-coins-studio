#!/bin/bash
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$ROOT/.build/tests" "$ROOT/.build/swift-module-cache"
xcrun swiftc -swift-version 5 -suppress-warnings -module-cache-path "$ROOT/.build/swift-module-cache" \
  "$ROOT/Sources/TwoOfCoinsStudio/AudioEngine.swift" "$ROOT/Sources/TwoOfCoinsStudio/CutActivity.swift" \
  "$ROOT/tests/CutActivityTests.swift" -o "$ROOT/.build/tests/cut-activity-tests"
"$ROOT/.build/tests/cut-activity-tests" "$@"
node --test "$ROOT/tests/cut-timing.test.cjs"
