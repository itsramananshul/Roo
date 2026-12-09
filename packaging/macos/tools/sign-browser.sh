#!/bin/bash
# Re-points the install names and ad-hoc signs a rebranded Browser.app
# inside-out: libraries and tools, Sparkle, helper apps, the framework, the app.
#   sign-browser.sh /path/to/Browser.app
set -euo pipefail
APP="$1"
APP_ID="$(/usr/bin/plutil -extract CFBundleIdentifier raw "$APP/Contents/Info.plist")"
FW="$(find "$APP/Contents/Frameworks" -maxdepth 1 -name '*.framework' -type d | head -n 1)"
FW_NAME="$(basename "$FW" .framework)"
VER="$(readlink "$FW/Versions/Current")"
V="$FW/Versions/$VER"

# The names were patched in place (same length); install_name_tool restates
# them so the load commands are authoritative, then the signatures are redone.
install_name_tool -id "@executable_path/../Frameworks/$FW_NAME.framework/Versions/$VER/$FW_NAME" "$V/$FW_NAME" 2>/dev/null
install_name_tool -id "@executable_path/../Frameworks/$FW_NAME.framework/Versions/$VER/Libraries/libaperitif.dylib" "$V/Libraries/libaperitif.dylib" 2>/dev/null
old_dep="$(otool -L "$V/Helpers/web_app_shortcut_copier" | awk '/Framework \(/{print $1}')"
install_name_tool -change "$old_dep" "@executable_path/../$FW_NAME" "$V/Helpers/web_app_shortcut_copier" 2>/dev/null

sign() { codesign --force --sign - --timestamp=none "$@"; }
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
sign "$APP"
codesign --verify --deep --strict "$APP"
