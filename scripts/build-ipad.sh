#!/bin/bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DERIVED="$ROOT/.build/ipad-derived"
MODE="simulator"
CONFIG="Debug"
SIM_NAME="iPad Pro 11-inch (M5)"
TEAM_ID="${PODCAST_DEVELOPMENT_TEAM:-432Q8M52L8}"
BUNDLE_ID="${PODCAST_IPAD_BUNDLE_ID:-com.twoofcoins.studio}"
DEVICE_ID=""

while [[ $# -gt 0 ]]; do
    case "$1" in
        --simulator) MODE="simulator"; shift ;;
        --device) MODE="device"; shift ;;
        --release) CONFIG="Release"; shift ;;
        --debug) CONFIG="Debug"; shift ;;
        --sim) SIM_NAME="$2"; shift 2 ;;
        --team) TEAM_ID="$2"; shift 2 ;;
        --bundle-id) BUNDLE_ID="$2"; shift 2 ;;
        --install) MODE="device"; DEVICE_ID="$2"; shift 2 ;;
        *) echo "Unknown option: $1" >&2; exit 1 ;;
    esac
done

ICON_OUT="$ROOT/packaging/iPad/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png"
if [[ ! -f "$ICON_OUT" && -f "$ROOT/packaging/AppIconSource.jpg" ]]; then
    mkdir -p "$(dirname "$ICON_OUT")"
    sips -s format png -z 1024 1024 "$ROOT/packaging/AppIconSource.jpg" --out "$ICON_OUT" >/dev/null
fi

if [[ "$MODE" == "simulator" ]]; then
    if [[ ! -f "$ROOT/.build/tinyasr/ios-sim/libtinyasr_bridge.a" || ! -f "$ROOT/.build/tinyasr/models/silero_vad.onnx" ]]; then
        "$ROOT/scripts/build-tinyasr.sh" --ios-sim
    fi
    echo "Building Two Of Coins Studio for iPad Simulator ($SIM_NAME, $CONFIG)…"
    xcodebuild \
        -project "$ROOT/TwoOfCoinsStudio.xcodeproj" \
        -scheme TwoOfCoinsStudioiPad \
        -configuration "$CONFIG" \
        -sdk iphonesimulator \
        -destination "platform=iOS Simulator,name=$SIM_NAME" \
        -derivedDataPath "$DERIVED" \
        PRODUCT_BUNDLE_IDENTIFIER="$BUNDLE_ID" \
        CODE_SIGNING_ALLOWED=NO \
        build
    APP_PATH="$DERIVED/Build/Products/$CONFIG-iphonesimulator/Two Of Coins Studio.app"
    echo "Built iPad Simulator app: $APP_PATH"
else
    if [[ ! -f "$ROOT/.build/tinyasr/ios/libtinyasr_bridge.a" || ! -f "$ROOT/.build/tinyasr/models/silero_vad.onnx" ]]; then
        "$ROOT/scripts/build-tinyasr.sh" --ios
    fi
    echo "Building Two Of Coins Studio for physical iPad ($CONFIG, team=$TEAM_ID, bundle=$BUNDLE_ID)…"
    xcodebuild \
        -project "$ROOT/TwoOfCoinsStudio.xcodeproj" \
        -scheme TwoOfCoinsStudioiPad \
        -configuration "$CONFIG" \
        -sdk iphoneos \
        -destination "generic/platform=iOS" \
        -derivedDataPath "$DERIVED" \
        DEVELOPMENT_TEAM="$TEAM_ID" \
        PRODUCT_BUNDLE_IDENTIFIER="$BUNDLE_ID" \
        -allowProvisioningUpdates \
        build
    APP_PATH="$DERIVED/Build/Products/$CONFIG-iphoneos/Two Of Coins Studio.app"
    echo "Built iPad Device app: $APP_PATH"
    if [[ -n "$DEVICE_ID" ]]; then
        echo "Installing on iPad ($DEVICE_ID)…"
        xcrun devicectl device install app --device "$DEVICE_ID" "$APP_PATH"
    fi
fi
