#!/bin/bash
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
if [ ! -f "$ROOT/.build/tinyasr/macos/libtinyasr_bridge.a" ] || [ ! -f "$ROOT/.build/tinyasr/models/silero_vad.onnx" ]; then
  "$ROOT/scripts/build-tinyasr.sh" --macos
fi
mkdir -p "$ROOT/.build/tests" "$ROOT/.build/swift-module-cache"
xcrun swiftc -swift-version 5 -suppress-warnings -module-cache-path "$ROOT/.build/swift-module-cache" \
  -import-objc-header "$ROOT/native/tinyasr-bridge/include/tinyasr_bridge.h" \
  -framework AVFoundation -framework Accelerate -framework MediaToolbox \
  "$ROOT/.build/tinyasr/macos/libtinyasr_bridge.a" -lz \
  "$ROOT/Sources/TwoOfCoinsStudio/AudioEngine.swift" \
  "$ROOT/Sources/TwoOfCoinsStudio/StudioLanguage.swift" \
  "$ROOT/Sources/TwoOfCoinsStudio/SpeechDetector.swift" \
  "$ROOT/Sources/TwoOfCoinsStudio/ProjectStore.swift" \
  "$ROOT/Sources/TwoOfCoinsStudio/ProjectValidator.swift" \
  "$ROOT/tests/SpeechDetectorTests.swift" \
  -o "$ROOT/.build/tests/speech-detector-tests"
TWOOFCOINS_SILERO_VAD_PATH="${TWOOFCOINS_SILERO_VAD_PATH:-$ROOT/.build/tinyasr/models/silero_vad.onnx}" \
  "$ROOT/.build/tests/speech-detector-tests" "$@"
