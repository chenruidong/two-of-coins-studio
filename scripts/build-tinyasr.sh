#!/bin/bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$HOME/.cargo/bin:$PATH"

COMMIT="c2e03f26442ab2e4b9e14c3919a85eede2f86d84"
VAD_GZ_SHA256="4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13"
VAD_RAW_SHA256="f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31"

VENDOR="$ROOT/.build/vendor/tinyasr"
OUT_ROOT="$ROOT/.build/tinyasr"
BRIDGE="$ROOT/native/tinyasr-bridge"
CARGO_TARGET_DIR="$ROOT/.build/tinyasr-cargo-target"

BUILD_MACOS=0
BUILD_IOS=0
BUILD_IOS_SIM=0

if [[ $# -eq 0 ]]; then
    BUILD_MACOS=1
else
    for arg in "$@"; do
        case "$arg" in
            --macos) BUILD_MACOS=1 ;;
            --ios) BUILD_IOS=1 ;;
            --ios-sim) BUILD_IOS_SIM=1 ;;
            --all) BUILD_MACOS=1; BUILD_IOS=1; BUILD_IOS_SIM=1 ;;
            *) echo "Usage: $0 [--macos] [--ios] [--ios-sim] [--all]" >&2; exit 1 ;;
        esac
    done
fi

if ! command -v cargo >/dev/null 2>&1; then
    echo "cargo not found. Install Rust (rustup) to build tinyasr-bridge." >&2
    exit 1
fi

mkdir -p "$ROOT/.build/vendor" "$OUT_ROOT/models"

# Fetch pinned upstream tinyasr source + silero_vad.onnx.gz (~2.5 MB sparse checkout, never 2 GB of all 75 languages)
if [[ ! -f "$VENDOR/Cargo.toml" || "$(git -C "$VENDOR" rev-parse HEAD 2>/dev/null || true)" != "$COMMIT" ]]; then
    rm -rf "$VENDOR"
    git clone --depth 1 --filter=blob:none --no-checkout https://github.com/dkaraush/tinyasr.git "$VENDOR"
    git -C "$VENDOR" fetch --depth 1 origin "$COMMIT"
    git -C "$VENDOR" sparse-checkout init --no-cone
    cat > "$VENDOR/.git/info/sparse-checkout" <<'SPARSE'
/Cargo.toml
/LICENSE
/README.md
/include/*
/src/**
/models/silero_vad.onnx.gz
SPARSE
    git -C "$VENDOR" checkout "$COMMIT"
fi

ACTUAL_COMMIT="$(git -C "$VENDOR" rev-parse HEAD)"
if [[ "$ACTUAL_COMMIT" != "$COMMIT" ]]; then
    echo "tinyasr commit mismatch: expected $COMMIT, got $ACTUAL_COMMIT" >&2
    exit 1
fi

printf '%s  %s\n' "$VAD_GZ_SHA256" "$VENDOR/models/silero_vad.onnx.gz" | shasum -a 256 -c - >/dev/null
VAD_OUT="$OUT_ROOT/models/silero_vad.onnx"
if [[ ! -f "$VAD_OUT" ]] || ! printf '%s  %s\n' "$VAD_RAW_SHA256" "$VAD_OUT" | shasum -a 256 -c - >/dev/null 2>&1; then
    gunzip -c "$VENDOR/models/silero_vad.onnx.gz" > "$VAD_OUT.partial"
    printf '%s  %s\n' "$VAD_RAW_SHA256" "$VAD_OUT.partial" | shasum -a 256 -c - >/dev/null
    mv "$VAD_OUT.partial" "$VAD_OUT"
fi

build_target() {
    local rust_target="$1"
    local out_subdir="$2"
    local extra_rustflags="${3:-}"
    mkdir -p "$OUT_ROOT/$out_subdir"
    printf 'Building tinyasr-bridge (%s)…\n' "$rust_target"
    CARGO_TARGET_DIR="$CARGO_TARGET_DIR" \
    RUSTFLAGS="$extra_rustflags" \
    cargo build --manifest-path "$BRIDGE/Cargo.toml" --release --target "$rust_target"
    cp "$CARGO_TARGET_DIR/$rust_target/release/libtinyasr_bridge.a" "$OUT_ROOT/$out_subdir/libtinyasr_bridge.a"
    printf 'Built %s (%s)\n' "$OUT_ROOT/$out_subdir/libtinyasr_bridge.a" "$(ls -lh "$OUT_ROOT/$out_subdir/libtinyasr_bridge.a" | awk '{print $5}')"
}

if [[ "$BUILD_MACOS" == "1" ]]; then
    MAC_ARCH="${PODCAST_ARCH:-$(uname -m)}"
    if [[ "$MAC_ARCH" == "arm64" ]]; then
        build_target "aarch64-apple-darwin" "macos" "-C link-arg=-mmacosx-version-min=14.0"
    else
        build_target "x86_64-apple-darwin" "macos" "-C link-arg=-mmacosx-version-min=14.0"
    fi
fi

if [[ "$BUILD_IOS" == "1" ]]; then
    IPHONEOS_DEPLOYMENT_TARGET=17.0 build_target "aarch64-apple-ios" "ios" ""
fi

if [[ "$BUILD_IOS_SIM" == "1" ]]; then
    IPHONEOS_DEPLOYMENT_TARGET=17.0 build_target "aarch64-apple-ios-sim" "ios-sim" ""
fi
