#!/bin/bash
# Compiles Roo's on-device macOS helpers:
#   roo-transcribe  speech-to-text (voice input, video/audio transcripts with
#                   word timings), audio conversion (WAV/M4A) and translation
#   roo-ocr         text recognition in images (Vision), for screen text
#
#   native/macos/build.sh                 → native/macos/.build/<helper> (dev)
#   native/macos/build.sh <resources-dir> → <resources-dir>/bin/<helper>
#
# The server looks in <resourcesDir>/bin first, then in the dev build path.
# macOS only; needs the Xcode command line tools (swiftc).
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "roo-transcribe and roo-ocr are macOS-only; skipping." >&2
  exit 0
fi

if [ $# -ge 1 ] && [ -n "$1" ]; then
  OUT_DIR="$1/bin"
else
  OUT_DIR="$HERE/.build"
fi
mkdir -p "$OUT_DIR"
TARGET="$(uname -m)-apple-macos13.0"

# SpeechAnalyzer and the Translation CLI session are macOS 26+; the binary still
# runs on macOS 13+ (Translation is weak-linked) and falls back to
# SFSpeechRecognizer there.
TRANSCRIBE="$OUT_DIR/roo-transcribe"
/usr/bin/xcrun swiftc -O -parse-as-library \
  -target "$TARGET" \
  -framework Speech -framework AVFoundation -framework NaturalLanguage \
  -Xlinker -weak_framework -Xlinker Translation \
  "$HERE/roo-transcribe.swift" -o "$TRANSCRIBE"

OCR="$OUT_DIR/roo-ocr"
/usr/bin/xcrun swiftc -O -parse-as-library \
  -target "$TARGET" \
  -framework Vision -framework ImageIO -framework CoreText \
  "$HERE/roo-ocr.swift" -o "$OCR"

# Ad-hoc signatures so Gatekeeper and TCC see a stable code identity.
/usr/bin/codesign --force -s - --identifier com.roo.transcribe "$TRANSCRIBE" >/dev/null 2>&1 || true
/usr/bin/codesign --force -s - --identifier com.roo.ocr "$OCR" >/dev/null 2>&1 || true

echo "$TRANSCRIBE"
echo "$OCR"
