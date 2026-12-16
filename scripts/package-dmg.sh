#!/bin/bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="${PODCAST_VERSION:-3.8.1}"
ARCH="${PODCAST_ARCH:-$(uname -m)}"
SIGN_IDENTITY="${PODCAST_SIGN_IDENTITY:--}"
NOTARY_PROFILE="${PODCAST_NOTARY_PROFILE:-}"
APP="$ROOT/dist/Two Of Coins Studio.app"
DMG="$ROOT/dist/Two-Of-Coins-Studio-$VERSION-$ARCH.dmg"

if [[ "${1:-}" != "--skip-build" ]]; then
    "$ROOT/scripts/build-app.sh"
fi
test -d "$APP" || { echo "App bundle missing: $APP" >&2; exit 1; }
BUNDLE_VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$APP/Contents/Info.plist")"
if [[ "$BUNDLE_VERSION" != "$VERSION" ]]; then
    echo "App version $BUNDLE_VERSION does not match requested DMG version $VERSION. Rebuild first." >&2
    exit 1
fi
if ! lipo -archs "$APP/Contents/MacOS/Two Of Coins Studio" | tr ' ' '\n' | grep -Fxq "$ARCH"; then
    echo "App does not contain the requested $ARCH architecture. Rebuild first." >&2
    exit 1
fi
for WEB_ASSET in index.html styles.css core.js review.js cut-timing.js i18n.js zh.json app.js; do
    test -s "$APP/Contents/Resources/web/$WEB_ASSET" || { echo "Editor asset missing from app bundle: $WEB_ASSET" >&2; exit 1; }
done
codesign --verify --deep --strict "$APP"
"$APP/Contents/MacOS/Two Of Coins Studio" --self-test

mkdir -p "$ROOT/.build" "$ROOT/dist"
STAGING="$(mktemp -d "$ROOT/.build/dmg-stage.XXXXXX")"
trap 'rm -rf "$STAGING"' EXIT

if [[ -n "$NOTARY_PROFILE" ]]; then
    if [[ "$SIGN_IDENTITY" == "-" ]]; then
        echo "Notarization requires PODCAST_SIGN_IDENTITY set to a Developer ID Application identity." >&2
        exit 1
    fi
    APP_ZIP="$STAGING/Two-Of-Coins-Studio-$VERSION-$ARCH-app.zip"
    printf 'Notarizing %s…\n' "$APP"
    ditto -c -k --keepParent "$APP" "$APP_ZIP"
    xcrun notarytool submit "$APP_ZIP" --keychain-profile "$NOTARY_PROFILE" --wait
    xcrun stapler staple "$APP"
    xcrun stapler validate "$APP"
    spctl --assess --type execute -vv "$APP"
    rm -f "$APP_ZIP"
fi

ditto "$APP" "$STAGING/Two Of Coins Studio.app"
ln -s /Applications "$STAGING/Applications"
if [[ -n "$NOTARY_PROFILE" ]]; then
    cat > "$STAGING/Install Two Of Coins Studio.txt" <<'EOF'
TWO OF COINS STUDIO / 两块钱编辑室

Drag Two Of Coins Studio to the Applications folder, then open it from Applications.
Requires macOS 14 or later and a Mac matching this disk image's architecture.

将 Two Of Coins Studio 拖入 Applications 文件夹，然后打开应用。
可在顶部菜单栏「窗口 (Window)」中切换中文 / English 界面语言。
已下载的转录模型会在应用更新后保留。

Transcription runs locally. The first transcription requires downloading a
multilingual Whisper model from the app. The model is not included in the DMG.
EOF
else
    cat > "$STAGING/Install Two Of Coins Studio.txt" <<'EOF'
TWO OF COINS STUDIO / 两块钱编辑室

Drag Two Of Coins Studio to the Applications folder, then open it from Applications.
Requires macOS 14 or later and a Mac matching this disk image's architecture.

将 Two Of Coins Studio 拖入 Applications 文件夹，然后打开应用。
可在顶部菜单栏「窗口 (Window)」中切换中文 / English 界面语言。
已下载的转录模型会在应用更新后保留。

This local build has an ad-hoc signature and is not Apple-notarized. If macOS
blocks the app after download, use System Settings > Privacy & Security >
Open Anyway for this app, if you trust this build. No global security settings
need to be changed.

Transcription runs locally. The first transcription requires downloading a
multilingual Whisper model from the app. The model is not included in the DMG.
EOF
fi

hdiutil create -volname "Two Of Coins Studio" -srcfolder "$STAGING" -ov -format UDZO \
    -imagekey zlib-level=9 "$DMG"
if [[ "$SIGN_IDENTITY" != "-" ]]; then
    codesign --force --timestamp --sign "$SIGN_IDENTITY" "$DMG"
fi
if [[ -n "$NOTARY_PROFILE" ]]; then
    printf 'Notarizing %s…\n' "$DMG"
    xcrun notarytool submit "$DMG" --keychain-profile "$NOTARY_PROFILE" --wait
    xcrun stapler staple "$DMG"
    xcrun stapler validate "$DMG"
    spctl --assess --type open --context context:primary-signature -vv "$DMG"
fi
hdiutil verify "$DMG"
(cd "$ROOT/dist" && shasum -a 256 "$(basename "$DMG")" > "$(basename "$DMG").sha256")
printf '\nPackaged %s\n' "$DMG"

RELEASE_COPY_DIR="${PODCAST_RELEASE_COPY_DIR:-}"
if [[ -n "$RELEASE_COPY_DIR" && -d "$RELEASE_COPY_DIR" ]]; then
    DMG_NAME="$(basename "$DMG")"
    cp "$DMG" "$RELEASE_COPY_DIR/$DMG_NAME"
    cp "$DMG.sha256" "$RELEASE_COPY_DIR/$DMG_NAME.sha256"
    (cd "$RELEASE_COPY_DIR" && shasum -a 256 -c "$DMG_NAME.sha256")
    printf 'Saved release copy to %s\n' "$RELEASE_COPY_DIR/$DMG_NAME"
fi
