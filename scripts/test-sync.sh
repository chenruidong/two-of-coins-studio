#!/bin/bash
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$ROOT/.build/tests" "$ROOT/.build/swift-module-cache"
xcrun swiftc -swift-version 5 -suppress-warnings -module-cache-path "$ROOT/.build/swift-module-cache" \
  -framework AVFoundation -framework Accelerate -framework MediaToolbox \
  "$ROOT/Sources/TwoOfCoinsStudio/AudioEngine.swift" "$ROOT/Sources/TwoOfCoinsStudio/AudioSync.swift" \
  "$ROOT/tests/AudioSyncTests.swift" -o "$ROOT/.build/tests/audio-sync-tests"
"$ROOT/.build/tests/audio-sync-tests" "$@"
