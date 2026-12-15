#!/bin/bash
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$ROOT/.build/tests" "$ROOT/.build/swift-module-cache"
swiftc -swift-version 5 -module-cache-path "$ROOT/.build/swift-module-cache" \
  "$ROOT/tests/TranscriberParserTests.swift" "$ROOT/tests/TranscriptionModelTests.swift" "$ROOT/Sources/TwoOfCoinsStudio/Transcriber.swift" "$ROOT/Sources/TwoOfCoinsStudio/WordAligner.swift" "$ROOT/Sources/TwoOfCoinsStudio/TranscriptionModels.swift" \
  -o "$ROOT/.build/tests/transcriber-parser-tests"
"$ROOT/.build/tests/transcriber-parser-tests" "$@"
