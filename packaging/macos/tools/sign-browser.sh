#!/bin/bash
# Re-points the install names and signs a Browser.app inside-out: libraries and
# tools, Sparkle, helper apps, the framework, the real browser executable, the
# app. Signs with ROO_SIGN_IDENTITY from ROO_SIGN_KEYCHAIN when set
# (tools/signing-identity.sh), ad hoc otherwise.
#   sign-browser.sh /path/to/Browser.app [--source-built]
set -euo pipefail
APP="$1"
APP_ID="$(/usr/bin/plutil -extract CFBundleIdentifier raw "$APP/Contents/Info.plist")"
FW="$(find "$APP/Contents/Frameworks" -maxdepth 1 -name '*.framework' -type d | head -n 1)"
FW_NAME="$(basename "$FW" .framework)"
VER="$(readlink "$FW/Versions/Current")"
V="$FW/Versions/$VER"

# The fallback's names were patched in place. Restate its install names
# before signing. The source build already links against its own names.
if [ "${2:-}" != "--source-built" ]; then
  install_name_tool -id "@executable_path/../Frameworks/$FW_NAME.framework/Versions/$VER/$FW_NAME" "$V/$FW_NAME" 2>/dev/null
  install_name_tool -id "@executable_path/../Frameworks/$FW_NAME.framework/Versions/$VER/Libraries/libaperitif.dylib" "$V/Libraries/libaperitif.dylib" 2>/dev/null
  old_dep="$(otool -L "$V/Helpers/web_app_shortcut_copier" | awk '/Framework \(/{print $1}')"
  install_name_tool -change "$old_dep" "@executable_path/../$FW_NAME" "$V/Helpers/web_app_shortcut_copier" 2>/dev/null
fi

SIGN_ARGS=(--sign "${ROO_SIGN_IDENTITY:--}")
if [ -n "${ROO_SIGN_KEYCHAIN:-}" ]; then
  SIGN_ARGS+=(--keychain "$ROO_SIGN_KEYCHAIN")
fi
sign() { codesign --force "${SIGN_ARGS[@]}" --timestamp=none "$@"; }
for lib in "$V"/Libraries/*.dylib; do
  sign -i "$APP_ID.$(basename "$lib" .dylib)" "$lib"
done
for tool in "$V"/Helpers/*; do
  # Only Mach-O tools carry their own signature; the crash placeholder script
  # is sealed by the framework signature like any other file.
  if [ -f "$tool" ] && file -b "$tool" | grep -q Mach-O; then
    sign -i "$APP_ID.$(basename "$tool")" "$tool"
  fi
done
[ -d "$V/Frameworks/Sparkle.framework" ] && sign --deep "$V/Frameworks/Sparkle.framework"
for helper in "$V"/Helpers/*.app; do
  sign "$helper"
done
sign "$FW"
# The bundle's CFBundleExecutable is Roo's launcher (tools/browser-launcher.c);
# the browser executable next to it runs as the same app, so it gets the app's
# identifier and its own signature.
MAIN_EXE="$(/usr/bin/plutil -extract CFBundleExecutable raw "$APP/Contents/Info.plist")"
for exe in "$APP"/Contents/MacOS/*; do
  if [ "$(basename "$exe")" != "$MAIN_EXE" ] && file -b "$exe" | grep -q Mach-O; then
    sign -i "$APP_ID" "$exe"
  fi
done
sign "$APP"
codesign --verify --deep --strict "$APP"
