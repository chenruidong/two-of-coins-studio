#!/bin/bash
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$ROOT/.build/tests" "$ROOT/.build/swift-module-cache"
xcrun swiftc -swift-version 5 -module-cache-path "$ROOT/.build/swift-module-cache" \
  "$ROOT/Sources/TwoOfCoinsStudio/StudioLanguage.swift" "$ROOT/tests/StudioLanguageTests.swift" \
  -o "$ROOT/.build/tests/language-tests"
(cd "$ROOT" && "$ROOT/.build/tests/language-tests")
