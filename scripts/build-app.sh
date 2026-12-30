#!/bin/bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BUILD="$ROOT/.build"
DIST="$ROOT/dist"
APP="$DIST/Two Of Coins Studio.app"
ARCH="${PODCAST_ARCH:-$(uname -m)}"
VERSION="${PODCAST_VERSION:-4.1.0}"
SDK="$(xcrun --show-sdk-path)"
WHISPER_BIN="${PODCAST_WHISPER_BIN:-$BUILD/whisper/bin/whisper-cli}"
TINYASR_LIB="$BUILD/tinyasr/macos/libtinyasr_bridge.a"
SILERO_VAD="$BUILD/tinyasr/models/silero_vad.onnx"

case "$ARCH" in arm64|x86_64) ;; *) echo "Unsupported architecture: $ARCH" >&2; exit 1 ;; esac
mkdir -p "$BUILD/swift-module-cache" "$DIST"

if [[ ! -x "$WHISPER_BIN" ]]; then
    "$ROOT/scripts/build-whisper.sh"
fi
if [[ ! -f "$TINYASR_LIB" || ! -f "$SILERO_VAD" ]]; then
    "$ROOT/scripts/build-tinyasr.sh" --macos
fi
if [[ ! -x "$WHISPER_BIN" ]]; then
    echo "Missing whisper-cli executable: $WHISPER_BIN" >&2
    exit 1
fi
if [[ ! -f "$TINYASR_LIB" || ! -f "$SILERO_VAD" ]]; then
    echo "Missing tinyasr-bridge static library or silero_vad.onnx model." >&2
    exit 1
fi
if ! lipo -archs "$WHISPER_BIN" | tr ' ' '\n' | grep -Fxq "$ARCH"; then
    echo "whisper-cli does not contain the $ARCH architecture. Rebuild it for this Mac." >&2
    exit 1
fi

printf 'Compiling Two Of Coins Studio (%s, macOS 14+)…\n' "$ARCH"
xcrun swiftc -O -whole-module-optimization \
    -sdk "$SDK" -target "$ARCH-apple-macosx14.0" \
    -module-cache-path "$BUILD/swift-module-cache" \
    -import-objc-header "$ROOT/native/tinyasr-bridge/include/tinyasr_bridge.h" \
    -L"$BUILD/tinyasr/macos" -ltinyasr_bridge -lz \
    -framework AppKit -framework WebKit -framework AVFoundation -framework Accelerate -framework MediaToolbox -framework UniformTypeIdentifiers \
    "$ROOT"/Sources/TwoOfCoinsStudio/*.swift -o "$BUILD/Two Of Coins Studio"

xcrun swiftc -O -sdk "$SDK" -target "$ARCH-apple-macosx14.0" \
    -module-cache-path "$BUILD/swift-module-cache" \
    "$ROOT/scripts/create-icon.swift" -o "$BUILD/create-icon"
"$BUILD/create-icon" "$BUILD/AppIcon.iconset" "$ROOT/packaging/AppIconSource.jpg"
iconutil -c icns "$BUILD/AppIcon.iconset" -o "$BUILD/AppIcon.icns"

# Only replace our generated app, after compilation has succeeded.
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/bin" "$APP/Contents/Resources/models" "$APP/Contents/Resources/licenses"
cp "$BUILD/Two Of Coins Studio" "$APP/Contents/MacOS/Two Of Coins Studio"
cp "$ROOT/packaging/Info.plist" "$APP/Contents/Info.plist"
plutil -replace CFBundleShortVersionString -string "$VERSION" "$APP/Contents/Info.plist"
cp "$BUILD/AppIcon.icns" "$APP/Contents/Resources/AppIcon.icns"
cp -R "$ROOT/Resources/web" "$APP/Contents/Resources/web"
cp "$WHISPER_BIN" "$APP/Contents/Resources/bin/whisper-cli"
cp "$SILERO_VAD" "$APP/Contents/Resources/models/silero_vad.onnx"
cp "$ROOT/docs/WHISPER-LICENSE.txt" "$APP/Contents/Resources/licenses/WHISPER-LICENSE.txt"
cp "$ROOT/docs/WHISPER-MODEL-LICENSE.txt" "$APP/Contents/Resources/licenses/WHISPER-MODEL-LICENSE.txt"
cp "$ROOT/docs/TINYASR-LICENSE.txt" "$APP/Contents/Resources/licenses/TINYASR-LICENSE.txt"
cp "$ROOT/docs/SILERO-VAD-LICENSE.txt" "$APP/Contents/Resources/licenses/SILERO-VAD-LICENSE.txt"

SIGN_IDENTITY="${PODCAST_SIGN_IDENTITY:--}"
if [[ "$SIGN_IDENTITY" == "-" ]]; then
    # Local ad-hoc signing for development builds.
    codesign --force --sign - "$APP/Contents/Resources/bin/whisper-cli"
    codesign --force --sign - "$APP"
else
    # Developer ID signing with hardened runtime and secure timestamp for notarization.
    codesign --force --options runtime --timestamp --sign "$SIGN_IDENTITY" "$APP/Contents/Resources/bin/whisper-cli"
    codesign --force --options runtime --timestamp --sign "$SIGN_IDENTITY" "$APP"
fi
codesign --verify --deep --strict --verbose=2 "$APP"
plutil -lint "$APP/Contents/Info.plist"
printf '\nBuilt %s\n' "$APP"
