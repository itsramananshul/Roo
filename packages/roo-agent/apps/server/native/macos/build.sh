#!/bin/bash
# Compiles roo-transcribe, the on-device speech helper for voice input.
#
#   native/macos/build.sh                 → native/macos/.build/roo-transcribe (dev)
#   native/macos/build.sh <resources-dir> → <resources-dir>/bin/roo-transcribe
#
# The server looks in <resourcesDir>/bin first, then in the dev build path.
# macOS only; needs the Xcode command line tools (swiftc).
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SOURCE="$HERE/roo-transcribe.swift"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "roo-transcribe is macOS-only; skipping." >&2
  exit 0
fi

if [ $# -ge 1 ] && [ -n "$1" ]; then
  OUT_DIR="$1/bin"
else
  OUT_DIR="$HERE/.build"
fi
mkdir -p "$OUT_DIR"
OUT="$OUT_DIR/roo-transcribe"

# SpeechAnalyzer is macOS 26+; the binary still runs on macOS 13+ and falls back
# to SFSpeechRecognizer there.
/usr/bin/xcrun swiftc -O -parse-as-library \
  -target "$(uname -m)-apple-macos13.0" \
  -framework Speech -framework AVFoundation \
  "$SOURCE" -o "$OUT"

# Ad-hoc signature so Gatekeeper and TCC see a stable code identity.
/usr/bin/codesign --force -s - --identifier com.roo.transcribe "$OUT" >/dev/null 2>&1 || true

echo "$OUT"
