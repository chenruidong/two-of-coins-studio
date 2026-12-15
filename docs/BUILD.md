# Build Two Of Coins Studio

The app uses AppKit, WKWebView, AVFoundation, and a bundled, locally compiled
`whisper.cpp` command-line transcriber. It needs no Node runtime or paid API key.

## Requirements

- macOS 14 or later. The supplied release is for Apple Silicon (`arm64`).
- Apple Command Line Tools, including `swiftc`, `clang`, `xcrun`, and `git`.
- CMake and internet access for the first Whisper engine build.
- `hdiutil`, `iconutil`, and `codesign`, supplied by macOS.

The initial build downloads the pinned Whisper engine source; the build helper
verifies its archive SHA-256. The multilingual speech model is downloaded
separately by the app after an explicit user action and is not part of the DMG.

## Release build

From the repository root:

```sh
./scripts/package-dmg.sh
```

Outputs:

```text
dist/Two Of Coins Studio.app
dist/Two-Of-Coins-Studio-3.2.1-arm64.dmg
dist/Two-Of-Coins-Studio-3.2.1-arm64.dmg.sha256
```

If `PODCAST_RELEASE_COPY_DIR` is set to an existing directory, `./scripts/package-dmg.sh` also copies both the `.dmg` and `.dmg.sha256` there and verifies the copied checksum.

To build only the app, run `./scripts/build-app.sh`. To package an already verified
app without recompiling, run `./scripts/package-dmg.sh --skip-build`.

The scripts compile for the current Mac's architecture by default. `PODCAST_ARCH`
and `PODCAST_VERSION` can override the architecture and displayed version;
the bundled Whisper binary must contain the requested architecture. Use
`PODCAST_WHISPER_BIN` to provide an existing compatible engine.

Swift's module cache lives inside `.build/swift-module-cache`, so a restricted
build does not need to write into the user's global compiler cache. The app icon
is generated from the vector drawing in `scripts/create-icon.swift`.

## Verification and installation

The build verifies the app's local signature and property list. Packaging runs
the native audio self-test, verifies the disk image, and writes a SHA-256 receipt.
The audio check exercises importing, waveform extraction, timeline gaps,
reordering, overlapping clips, stereo WAV export, and M4A encoding. Additional manual checks:

```sh
codesign --verify --deep --strict --verbose=2 'dist/Two Of Coins Studio.app'
'dist/Two Of Coins Studio.app/Contents/MacOS/Two Of Coins Studio' --self-test
hdiutil verify dist/Two-Of-Coins-Studio-3.2.1-arm64.dmg
(cd dist && shasum -a 256 -c Two-Of-Coins-Studio-3.2.1-arm64.dmg.sha256)
open 'dist/Two Of Coins Studio.app'
```

Open the DMG and drag the app to Applications. This development release uses an
ad-hoc signature. It has no Developer ID signature or Apple notarization; the
build does not claim either. A downloaded copy may require the normal per-app
Open Anyway approval in System Settings > Privacy & Security.

The app bundle is self-contained except for the model downloaded on first use.
Projects and imported audio stay outside the installed app bundle.

When building under an agent sandbox, macOS image, audio, signing, and disk-image
services can require an approved process outside that sandbox. In particular,
`iconutil` can report `Invalid Iconset` and an AVFoundation import can report a
generic failure when those services are blocked. The normal Terminal build does
not require changing global macOS security settings.
