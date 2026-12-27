#!/bin/bash
#
# Packages Roo for Apple Silicon Macs running macOS 13 or later.
# Build the server and extension first (see README.md).
#
#   ./build-macos.sh
#   ./build-macos.sh ~/Downloads/BrowserOS_neo_v0.52.1.1_arm64.dmg
#   ROO_BROWSER_APP=/path/to/Roo.app ./build-macos.sh
#   ROO_PREBUILT_BROWSER_APP=/path/to/Browser.app ./build-macos.sh
#
# A source-built Roo browser already has its product resources. The fallback
# downloads or uses the pinned upstream DMG and applies the rebranded paks and
# bundle changes for that exact build. ROO_PREBUILT_BROWSER_APP reuses the
# inner Browser.app copied out of a published Roo DMG for Chromium only, so a
# change to the extension, server or launcher can ship without rebuilding
# Chromium; everything else is built fresh from this checkout.
#
# Output: dist/Roo-<ROO_VERSION>-arm64.dmg

set -euo pipefail

ROO_VERSION="0.0.202"
BROWSER_VERSION="0.52.1.1"
BROWSER_DMG_URL="https://cdn.browseros.com/releases/browserclaw/${BROWSER_VERSION}/macos/BrowserOS_neo_v${BROWSER_VERSION}_arm64.dmg"
BROWSER_DMG_SHA256="f7c00eac4291717da874a55e5cb0fe839e3432452b94932a6b087c450b9e4375"
OLD_EXTENSION_ID="pjimfkbpehlcllblajnpfamdfjhhlgkc"
EXTENSION_VERSION="0.0.202"
# Both browser variants use this ID so profile settings and storage carry over.
ROO_EXTENSION_ID="iabchgbhjfnkjmbmhcncfjmjbdiomica"
ROO_COMPONENT_DIR="roo_assistant"
# The prebuilt browser's catalog slot must use a different ID from the
# command-line fallback, which would otherwise be blocked by the catalog.
NEW_EXTENSION_ID="ljjkjdepjbhlhpenddldhcilghgpbjhl"
ROO_EXTENSION_KEY="MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAvf3YD11dfqeKltkO0N2dIZI3ZOr7aQHqaszQ0OW5TQ5W8xbOzswPDhalTnXsVYjkFugV7XB2/vcy9488F5OBg21fSJ742npmq2kAedFTzNX1tQlKoElNxanXaHKg6jFNsYNfiOWyhlM2E6wP5+UFfnADg3oDy2ov4jYENd4ERETyRSvuQjXMwUyV2AutCPSgWy9tmPV6cOK6sZFV7UAUOKFaPqHreQrm9ilauIOgq3l9TpdytULTRQ5mwBV6GUkA7vFgWfowF2e3Y+Jrlb+Yph0JMpYVmOdiyRlgMNvOm4QAKLP9q9L+EETMpps6mpyWgTYpktHeAM4FvRIXqcp1tQIDAQAB"
# The production build of apps/app ("bun run build" there). Override with
# ROO_EXTENSION_BUILD=/path/to/chrome-mv3.
REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
EXTENSION_BUILD="${ROO_EXTENSION_BUILD:-$REPO_ROOT/packages/roo-agent/apps/app/dist/chrome-mv3}"

# Source and patched hashes from assets/paks/manifest.json.
RESOURCES_SRC_SHA256="c1483419b9c5a7043be41043c04b565975fe9292c37ad04f111f4205388255ab"
RESOURCES_OUT_SHA256="d671adcccfb5d103bc1683aaa70ebb9f3555e1eaf06eabacc6320c2a1f66f7c1"
CHROME100_SRC_SHA256="5207eba825fae2a245030b871f877014f6e59e627d1c61f24ec5db07ea31e00c"
CHROME100_OUT_SHA256="d23afe1d3fce9fe0273f1ccef9eb36c67ba6803247d1a45ad045af110b407a5d"
CHROME200_SRC_SHA256="e3f3f39ce63904068b7466837e70271fc6b55e769d5bc7fac09ff5ee8c03b9f7"
CHROME200_OUT_SHA256="db159f6acde3b3829476275046ba0fd3868af87d8e3864a76f3424748dd68c4f"
LOCALE_SRC_SHA256="fdb6e1624e9b400ef58c5d9704b9e594acf13ea4fd040372eca97b660cd3da14"
LOCALE_OUT_SHA256="a183cdc4aa0d785605dbe1f6946aa4f96fdc6fb02d27f034507f24433b5c7829"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ASSETS="$SCRIPT_DIR/assets"
WORK="$SCRIPT_DIR/build"
CACHE="$WORK/cache"
STAGE="$WORK/stage"
DIST="$SCRIPT_DIR/dist"
DMG_PATH="${1:-$CACHE/BrowserOS_neo_v${BROWSER_VERSION}_arm64.dmg}"
SOURCE_APP="${ROO_BROWSER_APP:-}"
PREBUILT_BROWSER=0
if [ -n "${ROO_PREBUILT_BROWSER_APP:-}" ]; then
  [ -z "${ROO_BROWSER_APP:-}" ] ||
    fail "Set only one of ROO_BROWSER_APP and ROO_PREBUILT_BROWSER_APP."
  SOURCE_APP="$ROO_PREBUILT_BROWSER_APP"
  PREBUILT_BROWSER=1
fi
USE_COMPONENT=0

step() { printf '\n==> %s\n' "$1"; }
fail() { echo "$1" >&2; exit 1; }

if [ "$(uname -s)" != "Darwin" ]; then
  echo "build-macos.sh runs on macOS only." >&2
  exit 1
fi
if [ "$(uname -m)" != "arm64" ]; then
  echo "This build is arm64 only: the BrowserOS build ships an arm64 app." >&2
  exit 1
fi
MACOS_MAJOR="$(sw_vers -productVersion | cut -d. -f1)"
if [ "$MACOS_MAJOR" -lt 13 ]; then
  echo "The 0.52.1.1 app requires macOS 13 or later (this Mac runs $(sw_vers -productVersion))." >&2
  exit 1
fi
for tool in hdiutil codesign osacompile plutil xattr ditto curl unzip shasum \
            python3 cc otool install_name_tool; do
  command -v "$tool" >/dev/null 2>&1 || { echo "Missing required tool: $tool" >&2; exit 1; }
done
required_assets=(Roo.icns roo-server-resources-darwin-arm64.zip)
if [ -n "$SOURCE_APP" ]; then
  [ "$#" -eq 0 ] || fail "Choose either ROO_BROWSER_APP or an upstream DMG."
  [ -f "$SOURCE_APP/Contents/Info.plist" ] || fail "Invalid Roo browser app: $SOURCE_APP"
  [ "$(plutil -extract CFBundleIdentifier raw "$SOURCE_APP/Contents/Info.plist")" = "com.roo.browser.navigator" ] ||
    fail "ROO_BROWSER_APP must be a release build of Roo's Chromium."
  if [ "$PREBUILT_BROWSER" -eq 1 ]; then
    # A published Roo DMG's Browser.app already carries the Roo launcher as its
    # executable and Chromium moved aside as "Roo Browser".
    [ "$(plutil -extract CFBundleExecutable raw "$SOURCE_APP/Contents/Info.plist")" = "Roo" ] &&
      [ -x "$SOURCE_APP/Contents/MacOS/Roo Browser" ] ||
      fail "ROO_PREBUILT_BROWSER_APP must be the Browser.app from a packaged Roo.app (MacOS/Roo and MacOS/Roo Browser)."
  fi
  USE_COMPONENT=1
else
  required_assets+=(paks/resources.pak paks/chrome_100_percent.pak
                    paks/chrome_200_percent.pak paks/en.lproj-locale.pak)
fi
for asset in "${required_assets[@]}"; do
  [ -f "$ASSETS/$asset" ] || { echo "Missing asset: $ASSETS/$asset" >&2; exit 1; }
done

# The server is a prebuilt artifact and nothing else pins it, which is how a
# server older than the extension once shipped: the panel asked for
# /agents/:agentId/models, that build had no such route, and the model dropdown
# showed "Couldn't load models". Pin the artifact so a stale copy cannot slip in.
#
# The server binary is now roo-server inside roo-server-resources-*.zip, so the
# previous pin (f1db0654..., browseros-server-resources-darwin-arm64.zip) cannot
# match. Rebuild the artifact from this checkout, copy it to assets/, and paste
# the hash this check prints into SERVER_ZIP_SHA256.
SERVER_ZIP_SHA256="81598805386c5e854358e7d178d70c2a165b62b466c99caf23689e5c7dba8908"
server_zip_hash="$(shasum -a 256 "$ASSETS/roo-server-resources-darwin-arm64.zip" | cut -d' ' -f1)"
if [ -z "$SERVER_ZIP_SHA256" ]; then
  echo "Server artifact is not pinned yet:" >&2
  echo "  found $server_zip_hash" >&2
  echo "Check it is a fresh build (bun scripts/build/server.ts --target=darwin-arm64 --ci)," >&2
  echo "then set SERVER_ZIP_SHA256 in $0 to that hash." >&2
  exit 1
fi
if [ "$server_zip_hash" != "$SERVER_ZIP_SHA256" ]; then
  echo "Server artifact mismatch:" >&2
  echo "  expected $SERVER_ZIP_SHA256" >&2
  echo "  found    $server_zip_hash" >&2
  echo "Rebuild it with: bun scripts/build/server.ts --target=darwin-arm64 --ci" >&2
  exit 1
fi

# A DMG carrying the previous server would report the old version, and the
# updater would offer this release again forever.
server_zip_version="$(unzip -p "$ASSETS/roo-server-resources-darwin-arm64.zip" artifact-metadata.json |
  python3 -I -c 'import json, sys; print(json.load(sys.stdin).get("version", ""))')"
[ "$server_zip_version" = "$ROO_VERSION" ] ||
  fail "The server artifact is version '$server_zip_version', not $ROO_VERSION. Bump apps/server/package.json and rebuild it."

mkdir -p "$CACHE" "$DIST"
# Both browser sources stage the app here; start from an empty folder.
rm -rf "$STAGE"
mkdir -p "$STAGE"

if [ "$USE_COMPONENT" -eq 0 ]; then
  if [ ! -f "$DMG_PATH" ]; then
    step "Downloading BrowserOS neo $BROWSER_VERSION (arm64)"
    curl -L --fail --progress-bar -o "$DMG_PATH.part" "$BROWSER_DMG_URL"
    mv "$DMG_PATH.part" "$DMG_PATH"
  fi

  step "Checking the BrowserOS DMG"
  ACTUAL_DMG_SHA256="$(shasum -a 256 "$DMG_PATH" | awk '{print $1}')"
  if [ "$ACTUAL_DMG_SHA256" != "$BROWSER_DMG_SHA256" ]; then
    fail "Unexpected DMG contents (sha256 $ACTUAL_DMG_SHA256, expected $BROWSER_DMG_SHA256).
  Delete $DMG_PATH and run again; if it still differs, BrowserOS changed the
  $BROWSER_VERSION build and the patched paks in assets/paks must be rebuilt."
  fi
  echo "sha256 matches."

  MNT="$WORK/mnt"
  hdiutil detach "$MNT" -quiet >/dev/null 2>&1 || true
  rm -rf "$MNT" "$STAGE"
  mkdir -p "$MNT" "$STAGE"

  step "Mounting the BrowserOS DMG"
  hdiutil attach "$DMG_PATH" -nobrowse -readonly -mountpoint "$MNT" >/dev/null
  detach() { hdiutil detach "$MNT" -quiet >/dev/null 2>&1 || true; }
  trap detach EXIT

  # The 0.52.1.1 DMG ships the app inside a "BrowserOS neo" folder; older
  # releases put it at the volume root. Accept both.
  for candidate in "$MNT/BrowserOS neo/BrowserOS neo.app" "$MNT/BrowserOS neo.app"; do
    if [ -d "$candidate" ]; then
      SOURCE_APP="$candidate"
      break
    fi
  done
  if [ -z "$SOURCE_APP" ]; then
    SOURCE_APP="$(find "$MNT" -maxdepth 2 -name '*.app' -type d | head -n 1)"
  fi
  [ -n "$SOURCE_APP" ] && [ -d "$SOURCE_APP" ] ||
    { echo "No .app bundle found in the DMG (volume root: $(ls "$MNT" | tr '\n' ' '))." >&2; exit 1; }
fi
echo "Source app: $SOURCE_APP"

OUTER_APP="$STAGE/Roo.app"
BROWSER_APP="$OUTER_APP/Contents/Resources/Browser.app"

step "Creating the Roo app bundle"
APPLESCRIPT="$WORK/launcher.applescript"
cat > "$APPLESCRIPT" <<'APPLESCRIPT_END'
on run
    set here to POSIX path of (path to me)
    do shell script "nohup " & quoted form of (here & "Contents/Resources/launch.sh") & " >/dev/null 2>&1 &"
end run
APPLESCRIPT_END
osacompile -o "$OUTER_APP" "$APPLESCRIPT"
# osacompile writes a universal applet; the browser and server inside are
# arm64 only. Keep the outer app arm64 as well so an Intel Mac gets macOS's
# own "not supported on this Mac" message instead of a broken start.
APPLET_EXE="$OUTER_APP/Contents/MacOS/applet"
if lipo -archs "$APPLET_EXE" 2>/dev/null | grep -qw x86_64; then
  lipo -thin arm64 "$APPLET_EXE" -output "$APPLET_EXE.arm64"
  mv "$APPLET_EXE.arm64" "$APPLET_EXE"
fi
mkdir -p "$OUTER_APP/Contents/Resources"
ditto "$SOURCE_APP" "$BROWSER_APP"

FRAMEWORK_DIR="$(find "$BROWSER_APP/Contents/Frameworks" -maxdepth 1 -name '*.framework' -type d | head -n 1)"
[ -n "$FRAMEWORK_DIR" ] || { echo "Framework not found." >&2; exit 1; }
FRAMEWORK_BIN="$FRAMEWORK_DIR/Versions/Current/$(basename "$FRAMEWORK_DIR" .framework)"
[ -f "$FRAMEWORK_BIN" ] || { echo "Framework binary not found: $FRAMEWORK_BIN" >&2; exit 1; }

# grep exits 1 when it finds nothing, which under `set -o pipefail` aborts the
# script before the check below can report it. Count without tripping pipefail.
count_id() {
  { LC_ALL=C grep -a -o "$1" "$2" || true; } | wc -l | tr -d ' '
}

if [ "$USE_COMPONENT" -eq 1 ]; then
  [ "$(count_id "$ROO_EXTENSION_ID" "$FRAMEWORK_BIN")" -ge 1 ] ||
    fail "The source-built browser is missing the Roo Assistant component. Rebuild Chromium with the current Roo patch series."
else
  step "Patching the extension catalog id"
  BEFORE="$(count_id "$OLD_EXTENSION_ID" "$FRAMEWORK_BIN")"
  [ "$BEFORE" -eq 1 ] ||
    fail "Expected one extension id in the framework binary, found $BEFORE. This is not the $BROWSER_VERSION build the assets were made from."
  if command -v perl >/dev/null 2>&1; then
    LC_ALL=C perl -pi -e "s/$OLD_EXTENSION_ID/$NEW_EXTENSION_ID/g" "$FRAMEWORK_BIN"
  else
    LC_ALL=C sed -i '' "s/$OLD_EXTENSION_ID/$NEW_EXTENSION_ID/g" "$FRAMEWORK_BIN"
  fi
  AFTER_OLD="$(count_id "$OLD_EXTENSION_ID" "$FRAMEWORK_BIN")"
  AFTER_NEW="$(count_id "$NEW_EXTENSION_ID" "$FRAMEWORK_BIN")"
  if [ "$AFTER_OLD" -ne 0 ] || [ "$AFTER_NEW" -ne "$BEFORE" ]; then
    echo "Extension id patch failed (old=$AFTER_OLD new=$AFTER_NEW expected=$BEFORE)." >&2
    exit 1
  fi
  echo "Replaced $BEFORE occurrence(s)."

  step "Emptying the bundled extension list"
  # Roo's extension is loaded unpacked by launch.sh (see ROO_EXTENSION_KEY), so the
  # browser installs no packed extension of its own.
  EXT_DIR="$FRAMEWORK_DIR/Versions/Current/Resources/browseros_extensions"
  rm -f "${EXT_DIR:?}"/*.crx
  printf '{}\n' > "$EXT_DIR/bundled_extensions.json"

  # Copies a prebuilt pak only if the untouched file it replaces is the exact
  # build it was patched from, then checks the copy landed intact.
  install_pak() {
    local name="$1" src_sha="$2" out_sha="$3" dest="$4"
    local got
    got="$(shasum -a 256 "$dest" | awk '{print $1}')"
    if [ "$got" != "$src_sha" ]; then
      fail "Unexpected $name in the DMG (sha256 $got, expected $src_sha).
  The first-run download may be incomplete or BrowserOS rebuilt $BROWSER_VERSION.
  Delete $DMG_PATH and run again; if it still differs, rebuild assets/paks."
    fi
    cp "$ASSETS/paks/$name" "$dest"
    got="$(shasum -a 256 "$dest" | awk '{print $1}')"
    [ "$got" = "$out_sha" ] || fail "Patched $name did not copy cleanly (sha256 $got)."
    echo "$name patched."
  }

  step "Installing the rebranded resource paks"
  FRAMEWORK_RES="$FRAMEWORK_DIR/Versions/Current/Resources"
  install_pak resources.pak "$RESOURCES_SRC_SHA256" "$RESOURCES_OUT_SHA256" "$FRAMEWORK_RES/resources.pak"
  install_pak chrome_100_percent.pak "$CHROME100_SRC_SHA256" "$CHROME100_OUT_SHA256" "$FRAMEWORK_RES/chrome_100_percent.pak"
  install_pak chrome_200_percent.pak "$CHROME200_SRC_SHA256" "$CHROME200_OUT_SHA256" "$FRAMEWORK_RES/chrome_200_percent.pak"
  install_pak en.lproj-locale.pak "$LOCALE_SRC_SHA256" "$LOCALE_OUT_SHA256" "$FRAMEWORK_RES/en.lproj/locale.pak"
fi

step "Rebranding the app"
PLIST="$BROWSER_APP/Contents/Info.plist"
plutil -replace CFBundleName -string "Roo" "$PLIST"
plutil -replace CFBundleDisplayName -string "Roo" "$PLIST"
# The app would otherwise ask BrowserOS's Sparkle feed for updates and offer a
# "BrowserOS neo" build that replaces Roo. There is no Roo feed, so the updater
# stays off (the launcher also passes --disable-updates).
for key in SUEnableAutomaticChecks SUAutomaticallyUpdate SUAllowsAutomaticUpdates; do
  if plutil -extract "$key" raw "$PLIST" >/dev/null 2>&1; then
    plutil -replace "$key" -bool false "$PLIST"
  else
    plutil -insert "$key" -bool false "$PLIST"
  fi
done
# Permission prompts, Finder info and the Get Info version line carry the
# product name. This is the same replacement the paks make, so the two agree.
find "$BROWSER_APP/Contents/Resources" -name InfoPlist.strings -print0 |
  while IFS= read -r -d '' file; do
    LC_ALL=C sed -i '' 's/BrowserOS neo/Roo browser/g' "$file"
  done
# The browser's bundled servers are not part of the product: the launcher turns
# them off and starts Roo's server from Contents/Resources/server. Roo's own
# Chromium puts a copy in RooServer and older releases in BrowserClawServer,
# which would otherwise go stale next to the server from the artifact zip.
rm -rf "$BROWSER_APP/Contents/Resources/BrowserClawServer" \
  "$BROWSER_APP/Contents/Resources/RooServer"
for bundled in BrowserClawServer RooServer; do
  [ ! -e "$BROWSER_APP/Contents/Resources/$bundled" ] ||
    fail "Could not remove the browser's bundled $bundled server."
done

step "Setting the icon"
# Roo.icns was generated from the same artwork as roo.ico, so every size is
# already in the container; no conversion from .ico is involved.
cp "$ASSETS/Roo.icns" "$BROWSER_APP/Contents/Resources/app.icns"
cp "$ASSETS/Roo.icns" "$OUTER_APP/Contents/Resources/applet.icns"
# A distinct file name for the outer applet's icon: "applet" (osacompile's
# default) is exactly the case where Finder can fall back to the generic applet
# icon, and a new name also stops Launch Services serving a cached image after a
# rebuild. CFBundleIconFile is set to it below, once OUTER_PLIST exists.
cp "$ASSETS/Roo.icns" "$OUTER_APP/Contents/Resources/RooIcon.icns"
# macOS 11+ prefers the icon named by CFBundleIconName inside Assets.car. When
# Xcode's actool is available, compile the AppIcon catalog from Roo.icns's PNG
# set; otherwise remove the key so Finder and the Dock fall back to app.icns.
if command -v xcrun >/dev/null 2>&1 && xcrun --find actool >/dev/null 2>&1; then
  rm -rf "$WORK/Assets"
  mkdir -p "$WORK/Assets"
  if xcrun actool "$ASSETS/AppIcon.xcassets" \
      --compile "$WORK/Assets" \
      --platform macosx \
      --minimum-deployment-target 13.0 \
      --app-icon AppIcon \
      --output-partial-info-plist "$WORK/asset-info.plist" \
      >/dev/null 2>"$WORK/actool.log"; then
    cp "$WORK/Assets/Assets.car" "$BROWSER_APP/Contents/Resources/Assets.car"
    if plutil -extract CFBundleIconName raw "$PLIST" >/dev/null 2>&1; then
      plutil -replace CFBundleIconName -string AppIcon "$PLIST"
    else
      plutil -insert CFBundleIconName -string AppIcon "$PLIST"
    fi
    echo "Assets.car rebuilt with the Roo icon."
  else
    echo "actool failed; using app.icns instead (see $WORK/actool.log)." >&2
    plutil -remove CFBundleIconName "$PLIST" 2>/dev/null || true
    rm -f "$BROWSER_APP/Contents/Resources/Assets.car"
  fi
else
  echo "actool not available; using app.icns instead."
  plutil -remove CFBundleIconName "$PLIST" 2>/dev/null || true
  # The upstream Assets.car still carries BrowserOS's dog icon under AppIcon.
  # With CFBundleIconName removed it is inert, but leaving it on disk keeps the
  # old art one key away from coming back; drop it so app.icns is the only icon.
  rm -f "$BROWSER_APP/Contents/Resources/Assets.car"
fi

step "Branding the notification helpers"
# macOS shows a notification under the app that posts it: Chromium's "Alerts"
# helpers, not the browser. Their name (InfoPlist.strings) and icon still said
# BrowserOS, so Roo's own notifications appeared as "BrowserOS neo" with the
# dog icon. Only the visible name and icon change; bundle ids and executables
# stay, so an identity-preserving build keeps every permission.
find "$FRAMEWORK_DIR/Versions/Current/Helpers" -maxdepth 1 -type d -name '*Alerts*.app' -print0 |
  while IFS= read -r -d '' helper; do
    helper_plist="$helper/Contents/Info.plist"
    plutil -replace CFBundleName -string "Roo" "$helper_plist"
    plutil -replace CFBundleDisplayName -string "Roo" "$helper_plist"
    find "$helper/Contents/Resources" -name InfoPlist.strings -print0 |
      while IFS= read -r -d '' strings_file; do
        plutil -replace CFBundleDisplayName -string "Roo" "$strings_file"
      done
    cp "$ASSETS/Roo.icns" "$helper/Contents/Resources/app.icns"
    if [ -f "$WORK/Assets/Assets.car" ] && plutil -extract CFBundleIconName raw "$PLIST" >/dev/null 2>&1; then
      cp "$WORK/Assets/Assets.car" "$helper/Contents/Resources/Assets.car"
      plutil -replace CFBundleIconName -string AppIcon "$helper_plist" 2>/dev/null ||
        plutil -insert CFBundleIconName -string AppIcon "$helper_plist"
    else
      plutil -remove CFBundleIconName "$helper_plist" 2>/dev/null || true
      rm -f "$helper/Contents/Resources/Assets.car"
    fi
    echo "Branded $(basename "$helper")."
  done

# ROO_KEEP_BROWSER_IDENTITY=1 skips the bundle rebrand below, so the browser keeps
# its current bundle id and keychain entry. Use it to update an existing install
# when nobody is at the Mac to approve the one-time keychain migration
# (tools/rebrand-migrate.sh); a fresh install never needs it.
if [ "$USE_COMPONENT" -eq 1 ]; then
  BROWSER_EXE="$(plutil -extract CFBundleExecutable raw "$BROWSER_APP/Contents/Info.plist")"
elif [ "${ROO_KEEP_BROWSER_IDENTITY:-0}" = "1" ]; then
  step "Keeping the browser's current identity (ROO_KEEP_BROWSER_IDENTITY=1)"
  BROWSER_EXE="$(plutil -extract CFBundleExecutable raw "$BROWSER_APP/Contents/Info.plist")"
else
  step "Removing the upstream branding from the browser bundle"
  # Idempotent; it verifies its own result and fails the build on anything left
  # that would show the old name on disk or in the UI. node, when present, is
  # used to rewrite the brotli-compressed resources (DevTools protocol text).
  python3 -I "$SCRIPT_DIR/tools/rebrand-browser.py" "$BROWSER_APP"
  BROWSER_EXE="$(plutil -extract CFBundleExecutable raw "$BROWSER_APP/Contents/Info.plist")"
  [ "$BROWSER_EXE" = "Roo Navigator" ] || fail "Unexpected browser executable after rebrand: $BROWSER_EXE"
fi

step "Adding the Roo extension"
[ -f "$EXTENSION_BUILD/manifest.json" ] ||
  fail "No extension build at $EXTENSION_BUILD. Run 'bun run build' in packages/roo-agent/apps/app first."
if [ "$USE_COMPONENT" -eq 1 ]; then
  EXTENSION_OUT="$BROWSER_APP/Contents/Resources/$ROO_COMPONENT_DIR"
  rm -rf "${EXTENSION_OUT:?}"
  BROWSER_API_PERMISSION=roo
else
  EXTENSION_OUT="$OUTER_APP/Contents/Resources/extension"
  BROWSER_API_PERMISSION=browserOS
fi
ditto "$EXTENSION_BUILD" "$EXTENSION_OUT"
python3 -I "$REPO_ROOT/packaging/tools/stage-extension.py" \
  "$EXTENSION_OUT/manifest.json" "$ROO_EXTENSION_KEY" "$ROO_EXTENSION_ID" \
  "$EXTENSION_VERSION" "$BROWSER_API_PERMISSION"

step "Adding the native agent server"
mkdir -p "$OUTER_APP/Contents/Resources/server"
unzip -q "$ASSETS/roo-server-resources-darwin-arm64.zip" -d "$OUTER_APP/Contents/Resources/server"
SERVER_BIN="$OUTER_APP/Contents/Resources/server/resources/bin/roo-server"
[ -f "$SERVER_BIN" ] || fail "The server artifact has no resources/bin/roo-server; rebuild it from this checkout."
chmod +x "$SERVER_BIN"

# --- uv for the Python compute tools ----------------------------------------
# The python, code_check, math and plot tools set up CPython and their
# packages on first use with uv (hash-locked wheels, into Roo's data folder;
# apps/server/src/tools/compute/python-runtime.ts). The server looks for uv
# next to roo-server. Pinned release, checked against its SHA-256.
UV_VERSION="0.13.10"
UV_SHA256="e419bf07533bdbf48795fc793601c834dd79db57a8c49ce8e25cfe3a8639958d"
UV_URL="https://github.com/astral-sh/uv/releases/download/$UV_VERSION/uv-aarch64-apple-darwin.tar.gz"
UV_TARBALL="$CACHE/uv-$UV_VERSION-aarch64-apple-darwin.tar.gz"
UV_BIN="$OUTER_APP/Contents/Resources/server/resources/bin/uv"
step "Adding uv $UV_VERSION for the Python tools"
if [ ! -f "$UV_TARBALL" ]; then
  curl -L --fail --progress-bar -o "$UV_TARBALL.part" "$UV_URL"
  mv "$UV_TARBALL.part" "$UV_TARBALL"
fi
uv_sha="$(shasum -a 256 "$UV_TARBALL" | awk '{print $1}')"
[ "$uv_sha" = "$UV_SHA256" ] || fail "Unexpected uv download (sha256 $uv_sha, expected $UV_SHA256).
Delete $UV_TARBALL and run again."
UV_EXTRACT="$WORK/uv"
rm -rf "$UV_EXTRACT"
mkdir -p "$UV_EXTRACT"
tar -xzf "$UV_TARBALL" -C "$UV_EXTRACT"
install -m 0755 "$UV_EXTRACT/uv-aarch64-apple-darwin/uv" "$UV_BIN"
rm -rf "$UV_EXTRACT"
"$UV_BIN" --version >/dev/null || fail "The bundled uv does not run."
echo "uv $UV_VERSION added."
# --- end uv ------------------------------------------------------------------

step "Building the on-device speech helper"
# Push-to-talk and the video/audio tools run roo-transcribe (speech, word
# timings, WAV/M4A conversion, translation) and roo-ocr (screen text) from
# resources/bin. The server artifact is cross-platform and does not carry them,
# so compile them here (needs swiftc from the Xcode command line tools).
TRANSCRIBE_BUILD="$REPO_ROOT/packages/roo-agent/apps/server/native/macos/build.sh"
TRANSCRIBE_BIN="$OUTER_APP/Contents/Resources/server/resources/bin/roo-transcribe"
OCR_BIN="$OUTER_APP/Contents/Resources/server/resources/bin/roo-ocr"
if [ -n "${ROO_PREBUILT_NATIVE_DIR:-}" ]; then
  # The two helpers from a published Roo.app's server/resources/bin, for a build
  # that must ship the same compiled code although Xcode has changed since.
  for helper in "$TRANSCRIBE_BIN" "$OCR_BIN"; do
    [ -x "$ROO_PREBUILT_NATIVE_DIR/$(basename "$helper")" ] ||
      fail "ROO_PREBUILT_NATIVE_DIR has no $(basename "$helper")."
    install -m 0755 "$ROO_PREBUILT_NATIVE_DIR/$(basename "$helper")" "$helper"
  done
  echo "roo-transcribe and roo-ocr reused from $ROO_PREBUILT_NATIVE_DIR."
elif xcrun --find swiftc >/dev/null 2>&1; then
  bash "$TRANSCRIBE_BUILD" "$OUTER_APP/Contents/Resources/server/resources" >/dev/null
  [ -x "$TRANSCRIBE_BIN" ] || fail "roo-transcribe did not build."
  [ -x "$OCR_BIN" ] || fail "roo-ocr did not build."
  echo "roo-transcribe and roo-ocr built."
else
  echo "swiftc not found: this build has no voice input or screen text (install the Xcode command line tools)." >&2
fi

step "Writing the launcher"
cat > "$OUTER_APP/Contents/Resources/launch.sh" <<'LAUNCH_SCRIPT'
#!/bin/bash
# Starts the Roo browser and its local agent server, and keeps the server
# alive for as long as the browser window is open. Roo.app runs this script.
set -u

# Without links: the updater looks for Roo's processes by their real path.
HERE="$(cd "$(dirname "$0")" && pwd -P)"
BROWSER_APP="$HERE/Browser.app"
# Read the executable and framework names from the bundle. CFBundleExecutable is
# Roo's launcher, which runs the real browser executable when given
# --user-data-dir; the framework is "Roo Navigator" after the rebrand and keeps
# its upstream name in an identity-preserving build.
BROWSER_EXE="$(/usr/bin/plutil -extract CFBundleExecutable raw "$BROWSER_APP/Contents/Info.plist")"
BROWSER_BIN="$BROWSER_APP/Contents/MacOS/$BROWSER_EXE"
FRAMEWORK_DIR="$(/bin/ls -d "$BROWSER_APP/Contents/Frameworks/"*.framework | /usr/bin/head -n 1)"
SERVER_BIN="$HERE/server/resources/bin/roo-server"
# Roo builds before the rename shipped the server under its BrowserOS-era name.
LEGACY_SERVER_BIN="$HERE/server/resources/bin/browseros_server"

DATA_ROOT="$HOME/Library/Application Support/Roo"
# The browser profile lives under Roo's own data root so it is independent of any
# existing BrowserOS install: a fresh Mac gets a working profile, and this one
# keeps the profile created on 2026-12-08 that already holds the owner's
# extensions. Override with ROO_PROFILE_DIR to reuse another profile deliberately.
PROFILE_DIR="${ROO_PROFILE_DIR:-$DATA_ROOT/profile}"
DATA_DIR="$DATA_ROOT/data"
EXECUTION_DIR="$DATA_DIR/execution"
LOG_DIR="$DATA_ROOT/logs"
mkdir -p "$PROFILE_DIR" "$DATA_DIR" "$EXECUTION_DIR" "$LOG_DIR"
# One spelling per profile, so every launch recognises the browser that has it.
PROFILE_DIR="$(cd "$PROFILE_DIR" && pwd -P)" || exit 1
# Each profile has its own server, told apart by the config it was started with.
SERVER_CONFIG="$DATA_ROOT/server.config.json"
if [ "$PROFILE_DIR" != "$(cd "$DATA_ROOT" && pwd -P)/profile" ]; then
  SERVER_CONFIG="$PROFILE_DIR/.roo-launcher/server.config.json"
fi

if [ "${1:-}" != --profile-locked ]; then
  exec >>"$LOG_DIR/launcher.log" 2>&1
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] launch"
fi

SERVER_PORT="${ROO_SERVER_PORT:-9216}"
CDP_PORT="${ROO_CDP_PORT:-9311}"

free_port() {
  local base="$1" port
  for ((port = base; port < base + 100; port++)); do
    if ! /usr/bin/nc -z 127.0.0.1 "$port" >/dev/null 2>&1; then
      echo "$port"
      return 0
    fi
  done
  return 1
}

# In the background: a launcher waiting for someone to press OK would keep the
# profile locked, and Roo could not be opened again.
show_error() {
  /usr/bin/osascript -e "display dialog \"$1\" buttons {\"OK\"} default button 1 with title \"Roo\" with icon stop" >/dev/null 2>&1 &
}

# Paths are matched as they are, and only up to their end: .../profile is not
# .../profile2.
escape_pattern() { printf '%s' "$1" | /usr/bin/sed 's/[][\\.^$*+?(){}|]/\\&/g'; }
BROWSER_PATTERN="user-data-dir=$(escape_pattern "$PROFILE_DIR")( -| [a-z]+:|\$)"
profile_browser_running() {
  /usr/bin/pgrep -f "$BROWSER_PATTERN" >/dev/null 2>&1
}

# Links and files the browser launcher was asked to open while Roo was not
# running (Roo is the default browser and a link was clicked). It leaves them
# here, one per line; only web pages and local files are taken.
PENDING_URLS="$DATA_ROOT/.pending-urls"
OPEN_URLS=()
take_pending_urls() {
  OPEN_URLS=()
  [ -s "$PENDING_URLS" ] || return 0
  local taken="$PENDING_URLS.$$" line
  /bin/mv -f "$PENDING_URLS" "$taken" 2>/dev/null || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      http://* | https://* | file://*) OPEN_URLS+=("$line") ;;
    esac
  done <"$taken"
  /bin/rm -f "$taken"
}
# Hands queued links to the running browser, which opens them in tabs.
open_pending_in_running_browser() {
  take_pending_urls
  if [ "${#OPEN_URLS[@]}" -gt 0 ]; then
    /usr/bin/open -a "$BROWSER_APP" "${OPEN_URLS[@]}"
  fi
}

# Double-clicking Roo while it is already running focuses the existing window.
if profile_browser_running; then
  take_pending_urls
  if [ "${#OPEN_URLS[@]}" -gt 0 ]; then
    /usr/bin/open -a "$BROWSER_APP" "${OPEN_URLS[@]}"
  else
    /usr/bin/open "$BROWSER_APP"
  fi
  exit 0
fi

# One launcher per profile, from here until it ends. Without this, Roo opened
# twice at once starts two browsers and two servers, and the launcher of a
# browser that just quit takes a reopened one for its own. The lock belongs to
# this process: it survives exec, child processes do not get it, and it is gone
# when the launcher ends in any way. 0.0.196 to 0.0.199 lock the same file.
if [ "${1:-}" != --profile-locked ]; then
  LOCK_FILE="$PROFILE_DIR/.roo-launcher/launcher.lock"
  if ! /bin/mkdir -p "${LOCK_FILE%/*}" || ! : >>"$LOCK_FILE"; then
    show_error "Roo could not write to its profile folder $PROFILE_DIR."
    exit 1
  fi
  # While another launcher has the lock, Roo is either closing, and this launch
  # goes on once it has, or starting, and then there is nothing left to do: that
  # launcher also opens the links queued for this one. zsystem returns 2 when
  # the lock is taken and 1 when the disk cannot lock at all.
  exec /bin/zsh -fc '
    zmodload zsh/system && zsystem flock -t 1 -e "$1"
    case $? in
      0) ;;
      2) until zsystem flock -t 0 -e "$1" 2>/dev/null; do
           /usr/bin/pgrep -f "$2" >/dev/null && exit 0
           /bin/sleep 0.2
         done ;;
      *) echo "Could not lock $1; starting without it." ;;
    esac
    exec /bin/bash "$0" --profile-locked
  ' "$HERE/launch.sh" "$LOCK_FILE" "$BROWSER_PATTERN"
fi

# While the updater (apps/server/src/lib/updates) replaces this app, a browser
# started here would be closed again or keep the old version running. So leave
# the start, and any queued links, to the updater: it opens Roo when it is done,
# also after a failure. Its open-allowed file says that starting is fine: before
# it closes Roo, and from the moment it opens Roo again. The updater of 0.0.200
# has no such file, and ends right after opening Roo. ps writes accents as
# escapes unless it is told that they are UTF-8.
UPDATES_DIR="${ROO_UPDATES_DIR:-$DATA_ROOT/updates}"
replacing_app() {
  [ ! -e "$UPDATES_DIR/open-allowed" ] &&
    LC_ALL=en_US.UTF-8 /bin/ps -axww -o command= | /usr/bin/grep -Fxq "/bin/bash $UPDATES_DIR/roo-install-helper.sh"
}
if replacing_app; then
  for ((i = 0; i < 20; i++)); do
    /bin/sleep 0.25
    # Start over with the launcher that is there now.
    replacing_app || exec /bin/bash "$HERE/launch.sh" --profile-locked
  done
  echo "An update is being installed; it opens Roo when it is done."
  exit 0
fi

take_pending_urls

# A server this profile's earlier session left behind still holds its port. It
# gets a moment to close, so Roo keeps the address that programs connected to
# it from outside were given.
OLD_SERVER_PATTERN="($(escape_pattern "$SERVER_BIN")|$(escape_pattern "$LEGACY_SERVER_BIN")) --config $(escape_pattern "$SERVER_CONFIG")\$"
if /usr/bin/pkill -f "$OLD_SERVER_PATTERN" >/dev/null 2>&1; then
  for ((i = 0; i < 20; i++)); do
    /usr/bin/pgrep -f "$OLD_SERVER_PATTERN" >/dev/null 2>&1 || break
    /bin/sleep 0.25
  done
  /usr/bin/pkill -KILL -f "$OLD_SERVER_PATTERN" >/dev/null 2>&1 || true
fi

SERVER_PORT="$(free_port "$SERVER_PORT")" || { echo "No free server port."; exit 1; }
CDP_PORT="$(free_port "$CDP_PORT")" || { echo "No free debugging port."; exit 1; }

# Logs of 0.0.200 and earlier can hold text an agent printed. Each is cleared
# once, here, where this profile's server does not run, and only while no other
# profile's does, as they share these files. The marker names those still to be
# cleared, so the next start tries only them again, or says "all cleared". One
# that is empty or a link says nothing, and it is replaced as a whole: never
# half written, never through a link. Nothing is deleted in a folder that is a
# link: what it leads to may not be Roo's. Keep this equal to ClearOldLogs in
# RooLauncher.cs.
OLD_LOGS_CLEARED="$DATA_ROOT/old-logs-cleared"
OLD_LOGS=(launcher.log server.log roo-server.log roo-server.log.old browseros-server.log browseros-server.log.old)
save_old_logs_marker() {
  local new
  new="$(/usr/bin/mktemp "$OLD_LOGS_CLEARED.XXXXXX")" || return 1
  printf '%s\n' "$@" > "$new" && /bin/mv -fh "$new" "$OLD_LOGS_CLEARED" && return
  /bin/rm -f "$new"
  return 1
}
if { [ -L "$OLD_LOGS_CLEARED" ] || ! /usr/bin/grep -qx "all cleared" "$OLD_LOGS_CLEARED" 2>/dev/null; } &&
  ! /usr/bin/pgrep -f "$(escape_pattern "$SERVER_BIN")|$(escape_pattern "$LEGACY_SERVER_BIN")" >/dev/null 2>&1; then
  if { [ ! -L "$OLD_LOGS_CLEARED" ] && [ -s "$OLD_LOGS_CLEARED" ]; } ||
    save_old_logs_marker "${OLD_LOGS[@]}"; then
    OLD_LOGS_LEFT=()
    OLD_LOGS_REPORT="cleared the logs of earlier versions"
    for name in "${OLD_LOGS[@]}"; do
      /usr/bin/grep -Fxq -- "$name" "$OLD_LOGS_CLEARED" || continue
      case "$name" in
        launcher.log | server.log) folder="$LOG_DIR" ;;
        *) folder="$EXECUTION_DIR" ;;
      esac
      if [ -L "$folder" ]; then
        OLD_LOGS_REPORT+="; left $name alone, as $folder is a link"
      elif ! reason="$(/bin/rm -f "$folder/$name" 2>&1)"; then
        OLD_LOGS_LEFT+=("$name")
        OLD_LOGS_REPORT+="; could not clear $name: $reason"
      fi
    done
    save_old_logs_marker "${OLD_LOGS_LEFT[@]-all cleared}"
    # This script was still writing to the removed launcher.log.
    exec >>"$LOG_DIR/launcher.log" 2>&1
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $OLD_LOGS_REPORT"
  fi
fi

if [ "@ROO_USE_COMPONENT@" = "1" ]; then
  BROWSER_PREFIX=roo
  BROWSER_LOAD_ARGS=()
else
  BROWSER_PREFIX=browseros
  BROWSER_LOAD_ARGS=(
    "--load-extension=$HERE/extension"
    --disable-features=DisableLoadExtensionCommandLineSwitch,ExtensionDisableUnsupportedDeveloper
  )
fi

# Roo opens the assistant's setup page on first run.
if [ ! -f "$PROFILE_DIR/Default/Preferences" ]; then
  mkdir -p "$PROFILE_DIR/Default"
  printf '{"%s":{"onboarding_completed":true}}' "$BROWSER_PREFIX" > "$PROFILE_DIR/Default/Preferences"
fi

# The browser launcher sets this when an installed web app started Roo: only the
# web app's window opens then. A link still needs a browser window.
WINDOW_ARGS=()
if [ -n "${ROO_NO_STARTUP_WINDOW:-}" ] && [ "${#OPEN_URLS[@]}" -eq 0 ]; then
  WINDOW_ARGS=(--no-startup-window)
fi
unset ROO_NO_STARTUP_WINDOW

CHROMIUM_VERSION="$(/bin/ls "$FRAMEWORK_DIR/Versions" | /usr/bin/grep -v '^Current$' | /usr/bin/head -n 1)"

# The start after an update brings back the tabs that were open, whatever the
# "On startup" setting is. The updater leaves the marker once Roo has stopped.
# It counts only when it is really gone, or every start would restore.
RESTORE_MARKER="$PROFILE_DIR/restore-tabs-once"
RESTORE_ARGS=()
if [ -e "$RESTORE_MARKER" ] && /bin/rm -f "$RESTORE_MARKER" && [ ! -e "$RESTORE_MARKER" ]; then
  RESTORE_ARGS=(--roo-restore-tabs-once)
fi
# The updater up to 0.0.200 leaves no marker, only its result, written right
# after it put this app in place. Look at it on the first start with this
# launcher; a copy installed by hand is newer than any earlier result.
FIRST_START="$DATA_ROOT/.restores-tabs-after-update"
if [ ! -e "$FIRST_START" ] && : 2>/dev/null > "$FIRST_START"; then
  LAST_INSTALL="$UPDATES_DIR/last-install.json"
  if /usr/bin/grep -q '"result":"ok"' "$LAST_INSTALL" 2>/dev/null &&
    [ ! "$HERE/../.." -nt "$LAST_INSTALL" ]; then
    RESTORE_ARGS=(--roo-restore-tabs-once)
  fi
fi
# The tabs need a window, also when a web app is the first thing opened.
if [ "${#RESTORE_ARGS[@]}" -gt 0 ]; then
  WINDOW_ARGS=()
fi

"$BROWSER_BIN" \
  "--user-data-dir=$PROFILE_DIR" \
  "--remote-debugging-port=$CDP_PORT" \
  "--${BROWSER_PREFIX}-cdp-port=$CDP_PORT" \
  "--disable-${BROWSER_PREFIX}-server" \
  --disable-updates \
  "--disable-${BROWSER_PREFIX}-server-updater" \
  "--${BROWSER_PREFIX}-server-port=$SERVER_PORT" \
  "--${BROWSER_PREFIX}-mcp-port=$SERVER_PORT" \
  "--${BROWSER_PREFIX}-proxy-port=$SERVER_PORT" \
  "--${BROWSER_PREFIX}-extensions-url=about:blank" \
  ${BROWSER_LOAD_ARGS[@]+"${BROWSER_LOAD_ARGS[@]}"} \
  --no-first-run \
  ${WINDOW_ARGS[@]+"${WINDOW_ARGS[@]}"} \
  ${RESTORE_ARGS[@]+"${RESTORE_ARGS[@]}"} \
  ${OPEN_URLS[@]+"${OPEN_URLS[@]}"} &
BROWSER_PID=$!

# A busy Mac can take over a minute to start the browser. Keep waiting for its
# port for as long as the browser process is alive; if it stops answering later,
# the wait below is the same. Only a browser that ended gets reported.
cdp_ready=0
while kill -0 "$BROWSER_PID" 2>/dev/null; do
  if /usr/bin/curl -sf --max-time 1 "http://127.0.0.1:$CDP_PORT/json/version" >/dev/null 2>&1; then
    cdp_ready=1
    break
  fi
  /bin/sleep 0.25
done
if [ "$cdp_ready" -ne 1 ]; then
  show_error "Roo's browser did not open its debugging port $CDP_PORT."
  exit 1
fi

# A link clicked while the browser was still starting was queued by a second
# launcher start; once the browser is up, macOS sends new links to it directly.
open_pending_in_running_browser
( /bin/sleep 5; open_pending_in_running_browser ) >/dev/null 2>&1 &

# The sidecar config is generated on every launch so the app stays relocatable.
cat > "$SERVER_CONFIG" <<EOF
{
  "ports": { "server": $SERVER_PORT, "cdp": $CDP_PORT, "proxy": $SERVER_PORT },
  "directories": {
    "resources": "$HERE/server/resources",
    "execution": "$EXECUTION_DIR"
  },
  "flags": { "allow_remote_in_mcp": false },
  "instance": {
    "client_id": "roo",
    "install_id": "roo-desktop",
    "roo_version": "@ROO_VERSION@",
    "chromium_version": "$CHROMIUM_VERSION"
  }
}
EOF

# Requests from Roo's panel carry this origin; passing it keeps the server's
# allowlist explicit whichever server build is bundled.
ROO_EXTENSION_ORIGIN="chrome-extension://@ROO_EXTENSION_ID@"

# The Claude and Codex agents do not spawn their CLIs directly: the server runs
# the @agentclientprotocol adapters through npx. That cache lives in
# ~/.npm/_npx, so clearing it used to break the first message of those two
# agents with no warning. Warm both adapters once per package version, in the
# background, through the user's login shell (a GUI launch has a minimal PATH and
# npx is usually only reachable from the shell profile).
warm_acp_adapter() {
  local name="$1" spec="$2"
  # The marker names the spec, so a version bump warms again. Keep these
  # specs equal to apps/server/src/lib/agents/host-acp/config.ts.
  local marker="$DATA_ROOT/acp-warm/$name@${spec##*@}"
  [ -f "$marker" ] && return 0
  /bin/mkdir -p "$DATA_ROOT/acp-warm"
  if /bin/zsh -lc "npx -y '$spec' --version" >/dev/null 2>&1; then
    /bin/rm -f "$DATA_ROOT/acp-warm/$name" "$DATA_ROOT/acp-warm/$name@"*
    /usr/bin/touch "$marker"
  fi
}
(
  warm_acp_adapter claude-agent-acp '@agentclientprotocol/claude-agent-acp@^0.115.1'
  warm_acp_adapter codex-acp '@agentclientprotocol/codex-acp@2.18.0'
) >/dev/null 2>&1 &

# ROO_DIR keeps the server's state (db/roo.sqlite, moved once from
# db/browseros.sqlite by the server) under Roo's data root. With
# ROO_MCP_PUBLIC_URL the server moves connected apps to this session's port.
start_server() {
  NODE_ENV=production ROO_DIR="$DATA_DIR" \
    ROO_MCP_PUBLIC_URL="http://127.0.0.1:$SERVER_PORT/mcp" \
    ROO_TRUSTED_ORIGINS="${ROO_TRUSTED_ORIGINS:-$ROO_EXTENSION_ORIGIN}" \
    "$SERVER_BIN" --config "$SERVER_CONFIG" >>"$LOG_DIR/server.log" 2>&1 &
  SERVER_PID=$!
}
# A server that is stuck does not react to being asked, so it is not waited for
# longer than 5 seconds.
stop_server() {
  local i
  if [ -n "${SERVER_PID:-}" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    for ((i = 0; i < 20; i++)); do
      kill -0 "$SERVER_PID" 2>/dev/null || break
      /bin/sleep 0.25
    done
    kill -KILL "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
}
trap stop_server EXIT
trap 'exit 0' INT TERM

# chrome://restart and Relaunch replace the browser process: a relauncher
# starts a new browser with the same arguments, so the first PID alone does
# not tell whether Roo is still open.
browser_running() {
  kill -0 "$BROWSER_PID" 2>/dev/null ||
    profile_browser_running
}

# Fails while the browser hangs, or macOS has paused it because memory ran out.
browser_answers() {
  /usr/bin/curl -sf --max-time 2 "http://127.0.0.1:$CDP_PORT/json/version" >/dev/null 2>&1
}

server_answers() {
  local i
  for ((i = 0; i < 120; i++)); do
    kill -0 "$SERVER_PID" 2>/dev/null || return 1
    if /usr/bin/curl -sf --max-time 1 "http://127.0.0.1:$SERVER_PORT/health" >/dev/null 2>&1; then
      return 0
    fi
    browser_running || exit 0
    # The server waits for the browser, so that time is not the server's.
    browser_answers || i=0
    /bin/sleep 0.25
  done
  return 1
}

reported=0
report_server() {
  [ "$reported" -eq 0 ] || return 0
  reported=1
  show_error "$1 See $LOG_DIR/server.log."
}

# Waits before the server is started again. The server ends itself when the
# browser stops answering, which is no fault of the server: it is started once
# the browser answers again, however long that takes. Other restarts back off,
# and a server that keeps dying is reported once instead of restarted forever.
restarts=0
last_restart=0
before_restart() {
  local now i
  if ! browser_answers; then
    echo "[$(/bin/date '+%Y-%m-%d %H:%M:%S')] the browser does not answer; the server starts again when it does"
    until browser_answers; do
      browser_running || exit 0
      /bin/sleep 2
    done
    return 0
  fi
  now="$(/bin/date +%s)"
  if [ $((now - last_restart)) -gt 600 ]; then restarts=0; reported=0; fi
  restarts=$((restarts + 1))
  if [ "$restarts" -gt 5 ]; then
    report_server "Roo's local server keeps stopping."
    while browser_running; do /bin/sleep 1; done
    exit 0
  fi
  echo "[$(/bin/date '+%Y-%m-%d %H:%M:%S')] server not running; restarting (attempt $restarts)"
  for ((i = 0; i < restarts; i++)); do
    /bin/sleep 1
    browser_running || exit 0
  done
  last_restart="$now"
}

# Starts the server until it answers. Giving up at the first failure would
# leave the browser open without a server, and opening Roo again only focuses
# that browser. One that runs without ever answering has already taken half a
# minute, so it is reported right away.
run_server() {
  until start_server && server_answers; do
    if kill -0 "$SERVER_PID" 2>/dev/null; then
      stop_server
      report_server "Roo could not start its local server on port $SERVER_PORT."
    fi
    before_restart
  done
}
run_server

# Open the assistant's setup page while nothing is configured.
SETUP_MARKER="$DATA_ROOT/setup-shown"
needs_setup=0
if [ ! -f "$SETUP_MARKER" ]; then
  needs_setup=1
else
  providers="$(/usr/bin/curl -sf --max-time 2 "http://127.0.0.1:$SERVER_PORT/providers" || true)"
  agents="$(/usr/bin/curl -sf --max-time 2 "http://127.0.0.1:$SERVER_PORT/agents" || true)"
  count_ids() { printf '%s' "$1" | /usr/bin/grep -o '"id"' | /usr/bin/wc -l | tr -d ' '; }
  if [ "$(count_ids "$providers")" -eq 0 ] && [ "$(count_ids "$agents")" -eq 0 ]; then
    needs_setup=1
  fi
fi

if [ "$needs_setup" -eq 1 ]; then
  extension_prefix="$ROO_EXTENSION_ORIGIN/"
  extension_ready=0
  for ((i = 0; i < 120; i++)); do
    targets="$(/usr/bin/curl -sf --max-time 2 "http://127.0.0.1:$CDP_PORT/json/list" || true)"
    case "$targets" in
      *"$extension_prefix"*) extension_ready=1; break ;;
    esac
    browser_running || exit 0
    /bin/sleep 0.25
  done
  if [ "$extension_ready" -eq 1 ]; then
    setup_url="${extension_prefix}app.html%23/onboarding/ai"
    for ((i = 0; i < 120; i++)); do
      if /usr/bin/curl -sf --max-time 2 -X PUT "http://127.0.0.1:$CDP_PORT/json/new?$setup_url" >/dev/null 2>&1; then
        : > "$SETUP_MARKER"
        break
      fi
      browser_running || exit 0
      /bin/sleep 0.25
    done
  fi
fi

# Keep the server up for as long as the browser is open. If it exits, every
# task in every tab loses its agent, so start it again; interrupted runs
# resume on their own.
while browser_running; do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    before_restart
    run_server
  fi
  /bin/sleep 1
done
LAUNCH_SCRIPT
sed -i '' -e "s/@ROO_VERSION@/$ROO_VERSION/" -e "s/@ROO_EXTENSION_ID@/$ROO_EXTENSION_ID/" \
  -e "s/@ROO_USE_COMPONENT@/$USE_COMPONENT/" \
  "$OUTER_APP/Contents/Resources/launch.sh"
if grep -q '@ROO_' "$OUTER_APP/Contents/Resources/launch.sh"; then
  fail "launch.sh still has an unfilled @ROO_...@ placeholder."
fi
chmod +x "$OUTER_APP/Contents/Resources/launch.sh"

step "Configuring the launcher app"
OUTER_PLIST="$OUTER_APP/Contents/Info.plist"
# LSUIElement must be false: Launch Services then reports the bundle as a normal
# app, which is what lets Spotlight (Cmd+Space) and Launchpad list it. As a
# background-only app it was invisible to app search even with a valid bundle id.
# The applet itself exits right after starting launch.sh, so the Dock icon only
# flashes at launch; the browser window remains the visible app.
plutil -replace LSUIElement -bool false "$OUTER_PLIST" 2>/dev/null ||
  plutil -insert LSUIElement -bool false "$OUTER_PLIST"
plutil -replace CFBundleName -string "Roo" "$OUTER_PLIST" 2>/dev/null ||
  plutil -insert CFBundleName -string "Roo" "$OUTER_PLIST"
plutil -replace CFBundleDisplayName -string "Roo" "$OUTER_PLIST" 2>/dev/null ||
  plutil -insert CFBundleDisplayName -string "Roo" "$OUTER_PLIST"
# osacompile emits an Info.plist with no CFBundleIdentifier, so Launch Services
# registered the app name-only and Spotlight's app results never surfaced it
# (Cmd+Space found nothing). A real id also makes "open -b com.roo.app" work and
# gives codesign a stable signing identifier instead of falling back to "Roo".
plutil -replace CFBundleIdentifier -string "com.roo.app" "$OUTER_PLIST" 2>/dev/null ||
  plutil -insert CFBundleIdentifier -string "com.roo.app" "$OUTER_PLIST"
plutil -replace CFBundleIconFile -string "RooIcon.icns" "$OUTER_PLIST" 2>/dev/null ||
  plutil -insert CFBundleIconFile -string "RooIcon.icns" "$OUTER_PLIST"
# CFBundleIconName outranks CFBundleIconFile and resolves inside Assets.car. For
# an applet, osacompile sets it to "applet", whose Assets.car entry is the blank
# generic scroll — so Finder and the Dock showed that and never read applet.icns.
# Removing it makes the RooIcon.icns above the icon that is actually used.
plutil -remove CFBundleIconName "$OUTER_PLIST" 2>/dev/null || true
# The updater and Finder's Get Info read the version from here.
plutil -replace CFBundleShortVersionString -string "$ROO_VERSION" "$OUTER_PLIST" 2>/dev/null ||
  plutil -insert CFBundleShortVersionString -string "$ROO_VERSION" "$OUTER_PLIST"
plutil -replace CFBundleVersion -string "$ROO_VERSION" "$OUTER_PLIST" 2>/dev/null ||
  plutil -insert CFBundleVersion -string "$ROO_VERSION" "$OUTER_PLIST"
# The local server runs under this app and starts the on-device speech helper
# (roo-transcribe) for push-to-talk; macOS refuses speech recognition and the
# microphone to an app whose Info.plist does not say why it wants them.
set_usage() {
  plutil -replace "$1" -string "$2" "$3" 2>/dev/null || plutil -insert "$1" -string "$2" "$3"
}
for plist in "$OUTER_PLIST" "$BROWSER_APP/Contents/Info.plist"; do
  set_usage NSSpeechRecognitionUsageDescription "Roo turns what you say into text on this Mac when you hold the push-to-talk key." "$plist"
  set_usage NSMicrophoneUsageDescription "Roo listens only while you hold the push-to-talk key." "$plist"
  set_usage NSAppleEventsUsageDescription "Roo asks another app to do something only when the task you gave it needs that." "$plist"
  set_usage NSAppleMusicUsageDescription "Roo uses your music library only when the task you gave it needs that." "$plist"
  set_usage NSCalendarsUsageDescription "Roo reads or adds calendar events only when the task you gave it needs that." "$plist"
  set_usage NSCameraUsageDescription "Roo uses the camera only when you ask it to take a photo or scan something." "$plist"
  set_usage NSContactsUsageDescription "Roo reads contacts only when the task you gave it needs them." "$plist"
  set_usage NSHomeKitUsageDescription "Roo controls your home accessories only when the task you gave it needs that." "$plist"
  set_usage NSPhotoLibraryUsageDescription "Roo opens your photos only when you pick one or the task you gave it needs one." "$plist"
  set_usage NSRemindersUsageDescription "Roo reads or adds reminders only when the task you gave it needs that." "$plist"
  set_usage NSSiriUsageDescription "Roo asks Siri only when you or the task you gave it asks it to." "$plist"
  set_usage NSSystemAdministrationUsageDescription "Roo changes a system setting only when you approve the task that needs it." "$plist"
done

step "Adding the browser launcher"
# Opening the inner Browser.app directly (a Dock item kept from a running Roo,
# Finder, Spotlight) started the browser with no arguments: a blank default
# profile with the upstream welcome screen and no Roo extension. The launcher
# becomes the bundle's executable; without --user-data-dir it queues the links
# macOS asked it to open (Roo as the default browser, started by a click) and
# opens Roo.app instead. It does the same for an installed web app that starts
# the browser on Roo's profile; otherwise it execs the real browser executable
# unchanged.
BROWSER_PLIST="$BROWSER_APP/Contents/Info.plist"
REAL_BROWSER_EXE="$(plutil -extract CFBundleExecutable raw "$BROWSER_PLIST")"
LAUNCHER_EXE="Roo"
if [ "$PREBUILT_BROWSER" -eq 1 ]; then
  # The packaged app already moved Chromium aside; compile this checkout's
  # launcher over the old one so it matches tools/browser-launcher.m.
  REAL_BROWSER_EXE="Roo Browser"
elif [ "$REAL_BROWSER_EXE" = "$LAUNCHER_EXE" ]; then
  # Roo's own Chromium names its executable "Roo" too. Move it aside so the
  # launcher can take the bundle's executable name; the framework and helpers
  # are found relative to the bundle, not by this name.
  [ "$USE_COMPONENT" -eq 1 ] ||
    fail "The browser executable is already the launcher; start from a fresh build."
  [ ! -e "$BROWSER_APP/Contents/MacOS/Roo Browser" ] ||
    fail "The browser executable is already the launcher; start from a fresh build."
  mv "$BROWSER_APP/Contents/MacOS/$REAL_BROWSER_EXE" "$BROWSER_APP/Contents/MacOS/Roo Browser"
  REAL_BROWSER_EXE="Roo Browser"
fi
cc -O2 -Wall -Werror -fobjc-arc -framework AppKit -mmacosx-version-min=13.0 \
  -DREAL_EXECUTABLE="\"$REAL_BROWSER_EXE\"" \
  -o "$BROWSER_APP/Contents/MacOS/$LAUNCHER_EXE" "$SCRIPT_DIR/tools/browser-launcher.m"
plutil -replace CFBundleExecutable -string "$LAUNCHER_EXE" "$BROWSER_PLIST"

step "Signing"
# A certificate kept on this Mac (tools/signing-identity.sh) gives every build
# the same designated requirement, so macOS keeps the permissions it granted
# (microphone, speech, other apps' data, Full Disk Access) across updates.
# ROO_SIGN_IDENTITY=- signs ad hoc instead.
if [ "${ROO_SIGN_IDENTITY:-}" != "-" ]; then
  # A failure here must stop the build: falling back to ad hoc would quietly
  # make macOS forget its permissions after the update.
  signing_env="$("$SCRIPT_DIR/tools/signing-identity.sh")" || {
    echo "Could not load the Roo signing certificate (set ROO_SIGN_IDENTITY=- to sign ad hoc)." >&2
    exit 1
  }
  eval "$signing_env"
fi
export ROO_SIGN_IDENTITY="${ROO_SIGN_IDENTITY:--}" ROO_SIGN_KEYCHAIN="${ROO_SIGN_KEYCHAIN:-}"
SIGN_ARGS=(--sign "$ROO_SIGN_IDENTITY")
[ -n "$ROO_SIGN_KEYCHAIN" ] && SIGN_ARGS+=(--keychain "$ROO_SIGN_KEYCHAIN")
xattr -cr "$OUTER_APP" 2>/dev/null || true
codesign --force "${SIGN_ARGS[@]}" --identifier com.roo.server "$SERVER_BIN"
if [ -f "$TRANSCRIBE_BIN" ]; then
  codesign --force "${SIGN_ARGS[@]}" --identifier com.roo.transcribe "$TRANSCRIBE_BIN"
fi
# uv for the Python tools (re-signed so the whole bundle carries one identity).
codesign --force "${SIGN_ARGS[@]}" --identifier com.roo.uv "$UV_BIN"
if [ -f "$OCR_BIN" ]; then
  codesign --force "${SIGN_ARGS[@]}" --identifier com.roo.ocr "$OCR_BIN"
fi
# Inside-out: libraries and tools, Sparkle, helper apps, framework, browser.
# The outer applet is then signed without --deep so it seals the browser's
# signatures instead of re-signing them with generic identifiers.
if [ "$USE_COMPONENT" -eq 1 ]; then
  "$SCRIPT_DIR/tools/sign-browser.sh" "$BROWSER_APP" --source-built
else
  "$SCRIPT_DIR/tools/sign-browser.sh" "$BROWSER_APP"
fi
codesign --force "${SIGN_ARGS[@]}" "$OUTER_APP"
codesign --verify --deep --strict "$OUTER_APP"
echo "Signature valid ($([ "$ROO_SIGN_IDENTITY" = "-" ] && echo "ad hoc" || echo "Roo Code Signing"))."

step "Building the DMG"
DMG_ROOT="$WORK/dmg"
rm -rf "$DMG_ROOT"
mkdir -p "$DMG_ROOT"
ditto "$OUTER_APP" "$DMG_ROOT/Roo.app"
ln -s /Applications "$DMG_ROOT/Applications"
cat > "$DMG_ROOT/Read Me.txt" <<'README_END'
Roo
===

Drag Roo to the Applications folder, then open it from Launchpad or Applications.

Requires macOS 13 (Ventura) or later on an Apple Silicon Mac.

The first time, macOS may warn that Roo is from an unidentified developer
because this build is signed locally and not notarized. Right-click Roo and
choose Open once. On macOS 15 or later, open System Settings, go to Privacy &
Security, and choose Open Anyway.

Roo keeps its profile, conversations and logs in:
  ~/Library/Application Support/Roo

To uninstall, quit Roo and delete Roo.app and that folder.
README_END

OUT_DMG="$DIST/Roo-${ROO_VERSION}-arm64.dmg"
# "hdiutil create -srcfolder" would open a disk named Roo on the desktop while it
# copies. So fill an empty image at a mount point of its own that Finder doesn't
# show, and compress that.
DMG_DRAFT="$WORK/dmg-draft.dmg"
DMG_MNT="$WORK/dmg-mnt"
close_draft() {
  for _ in 1 2 3 4 5; do
    hdiutil detach "$DMG_MNT" -quiet >/dev/null 2>&1 && return 0
    mount | grep -qF " on $DMG_MNT (" || return 0
    sleep 1
  done
  return 1
}
close_all() {
  close_draft || true
  if declare -F detach >/dev/null; then detach; fi
}
close_draft || fail "$DMG_MNT is still in use"
DMG_FINISHED="$WORK/dmg-finished.dmg"
rm -rf "$DMG_DRAFT" "$DMG_FINISHED" "$DMG_MNT"
mkdir -p "$DMG_MNT"
trap close_all EXIT
DMG_MB=$(($(du -sk "$DMG_ROOT" | cut -f1) * 112 / 102400 + 16))
hdiutil create -volname "Roo" -size "${DMG_MB}m" -fs APFS "$DMG_DRAFT" >/dev/null
hdiutil attach "$DMG_DRAFT" -nobrowse -noautoopen -mountpoint "$DMG_MNT" >/dev/null
ditto "$DMG_ROOT" "$DMG_MNT"
rm -rf "$DMG_MNT/.fseventsd" "$DMG_MNT/.Trashes" "$DMG_MNT/.Spotlight-V100"
# ditto can report success although a file is missing, for example when the
# image is full. So compare every file, mode and link with the originals.
list_files() {
  # Folders macOS itself may add to a disk don't count.
  local skip=(-path ./.fseventsd -o -path ./.Trashes -o -path ./.Spotlight-V100)
  (
    cd "$1" &&
      find . \( "${skip[@]}" \) -prune -o -mindepth 1 -exec stat -f '%Sp %N -> %Y' {} + &&
      find . \( "${skip[@]}" \) -prune -o -type f -exec shasum -a 256 {} +
  ) | LC_ALL=C sort
}
same_files() {
  list_files "$1" >"$WORK/dmg-files-1.txt" && list_files "$2" >"$WORK/dmg-files-2.txt" &&
    diff "$WORK/dmg-files-1.txt" "$WORK/dmg-files-2.txt" >&2
}
same_files "$OUTER_APP" "$DMG_MNT/Roo.app" || fail "The app in the disk image is not complete."
same_files "$DMG_ROOT" "$DMG_MNT" || fail "The disk image is not complete."
codesign --verify --deep --strict "$DMG_MNT/Roo.app" || fail "The signature of the app in the disk image is not valid."
rm -f "$WORK/dmg-files-1.txt" "$WORK/dmg-files-2.txt"
close_draft || fail "$DMG_MNT is still in use"
hdiutil convert "$DMG_DRAFT" -format UDZO -o "$DMG_FINISHED" >/dev/null
hdiutil verify -quiet "$DMG_FINISHED" || fail "The disk image is damaged."
# Only a complete installer gets the final name, so a failed build leaves the last good one.
mv -f "$DMG_FINISHED" "$OUT_DMG"
rm -rf "$DMG_DRAFT" "$DMG_MNT"

if declare -F detach >/dev/null; then detach; fi
trap - EXIT

printf '\nBuilt %s\n' "$OUT_DMG"
ls -lh "$OUT_DMG"
