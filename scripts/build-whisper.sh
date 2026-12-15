#!/bin/bash
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
VERSION=1.9.5
SHA256=ff1a9053feb509ff9d7729703355541ae9690073a6b1c40eb692c962e0dc1720
VENDOR="$ROOT/.build/vendor"
ARCHIVE="$VENDOR/whisper-v$VERSION.tar.gz"
SOURCE="$VENDOR/whisper.cpp-$VERSION"
BUILD="$ROOT/.build/whisper"
mkdir -p "$VENDOR" "$BUILD"
if [ ! -f "$ARCHIVE" ]; then
  curl --fail --location --retry 3 "https://github.com/ggml-org/whisper.cpp/archive/refs/tags/v$VERSION.tar.gz" -o "$ARCHIVE.partial"
  mv "$ARCHIVE.partial" "$ARCHIVE"
fi
printf '%s  %s\n' "$SHA256" "$ARCHIVE" | shasum -a 256 -c -
if [ ! -d "$SOURCE" ]; then
  tar -xzf "$ARCHIVE" -C "$VENDOR"
fi
# Static upstream libraries and embedded Metal sources make the helper portable:
# it links only to macOS frameworks, never to a developer's Homebrew dylibs.
cmake -S "$SOURCE" -B "$BUILD" -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_OSX_ARCHITECTURES=arm64 -DCMAKE_OSX_DEPLOYMENT_TARGET=14.0 \
  -DBUILD_SHARED_LIBS=OFF -DGGML_BACKEND_DL=OFF -DGGML_NATIVE=OFF \
  -DGGML_METAL=ON -DGGML_METAL_EMBED_LIBRARY=ON -DGGML_BLAS=ON \
  -DGGML_OPENMP=OFF -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF
cmake --build "$BUILD" --config Release --target whisper-cli -j "$(sysctl -n hw.ncpu)"
/usr/bin/codesign --force --sign - "$BUILD/bin/whisper-cli"
/usr/bin/otool -L "$BUILD/bin/whisper-cli"
printf 'Built %s\n' "$BUILD/bin/whisper-cli"
