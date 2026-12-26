/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The macOS install helper: a bash script the server writes next to the
 * downloaded DMG and spawns detached, because replacing Roo.app requires the
 * server (which lives inside that bundle) to be gone first.
 *
 *   mount DMG -> verify new Roo.app -> quit Roo (browser first, then anything
 *   left in the bundle) -> move old bundle to <bundle>.previous -> ditto new
 *   bundle in -> verify -> clear quarantine -> unmount -> relaunch
 *
 * Any failure after the old bundle is moved rolls it back and relaunches it.
 * A bad DMG is rejected before Roo is asked to quit, so the user's session is
 * never interrupted for an update that cannot be applied. The script only
 * touches the target bundle, its `.previous` sibling, the DMG, its own
 * log/result files and the empty `restore-tabs-once` marker in the browser's
 * profile folder; nothing else in ~/Library/Application Support/Roo (profile,
 * database, logs) is read or written.
 *
 * The marker is left once Roo has stopped, if its browser was open. launch.sh
 * (packaging/macos) removes it at the next start, of the new version or of the
 * old one after a failure, and has the browser reopen its windows and tabs.
 *
 * All inputs arrive through the environment, never argv, so the bundle path
 * does not appear on the helper's own command line, where the "processes
 * running from the bundle" scan would otherwise find and kill the helper.
 *
 *   ROO_UPDATE_DMG          downloaded DMG (required)
 *   ROO_UPDATE_TARGET       absolute path of the Roo.app to replace (required)
 *   ROO_UPDATE_BUNDLE_ID    CFBundleIdentifier the new bundle must carry
 *   ROO_UPDATE_LOG          log file (default: next to the DMG)
 *   ROO_UPDATE_RESULT       one-line JSON result file (optional)
 *   ROO_UPDATE_RELAUNCH     1 to `open` the app afterwards (default 1)
 *   ROO_UPDATE_QUIT_GRACE   seconds to wait for a clean quit (default 60)
 *   ROO_UPDATE_CLOSE_GRACE  seconds a DevTools close may take (default 20)
 *   ROO_UPDATE_DITTO        copy command (default /usr/bin/ditto; tests only)
 */

export const MACOS_INSTALL_HELPER_SCRIPT = `#!/bin/bash
set -u

DMG="\${ROO_UPDATE_DMG:-}"
TARGET="\${ROO_UPDATE_TARGET:-}"
BUNDLE_ID="\${ROO_UPDATE_BUNDLE_ID:-com.roo.app}"
LOG="\${ROO_UPDATE_LOG:-\${DMG%.dmg}.install.log}"
RESULT="\${ROO_UPDATE_RESULT:-}"
RELAUNCH="\${ROO_UPDATE_RELAUNCH:-1}"
QUIT_GRACE="\${ROO_UPDATE_QUIT_GRACE:-60}"
CLOSE_GRACE="\${ROO_UPDATE_CLOSE_GRACE:-20}"
DITTO="\${ROO_UPDATE_DITTO:-/usr/bin/ditto}"

log() { printf '[%s] %s\\n' "$(/bin/date '+%Y-%m-%d %H:%M:%S')" "$*" >>"$LOG"; }

write_result() {
  [ -n "$RESULT" ] || return 0
  local reason="$(printf '%s' "$2" | /usr/bin/tr -d '"\\\\' | /usr/bin/tr '\\n' ' ')"
  printf '{"result":"%s","reason":"%s","at":"%s","target":"%s"}\\n' \\
    "$1" "$reason" "$(/bin/date -u '+%Y-%m-%dT%H:%M:%SZ')" "$TARGET" >"$RESULT"
}

MNT=""
detach_dmg() {
  if [ -n "$MNT" ]; then
    /usr/bin/hdiutil detach "$MNT" -quiet >/dev/null 2>&1 ||
      /usr/bin/hdiutil detach "$MNT" -force -quiet >/dev/null 2>&1 || true
    /bin/rmdir "$MNT" 2>/dev/null || true
    MNT=""
  fi
}
trap detach_dmg EXIT

fail() {
  log "FAILED: $1"
  write_result failed "$1"
  exit 1
}

relaunch() {
  if [ "$RELAUNCH" = "1" ] && [ -d "$1" ]; then
    /usr/bin/open "$1" >/dev/null 2>&1 || log "could not relaunch $1"
  fi
}

# --- Validate inputs -------------------------------------------------------
[ -n "$DMG" ] && [ -f "$DMG" ] || fail "DMG not found: $DMG"
TARGET="\${TARGET%/}"
case "$TARGET" in
  /*.app) ;;
  *) fail "target is not an absolute .app path: $TARGET" ;;
esac
case "$TARGET" in
  *"/Library/Application Support/"*) fail "refusing a target inside Application Support: $TARGET" ;;
esac
[ -d "$TARGET" ] || fail "target app does not exist: $TARGET"
BACKUP="$TARGET.previous"
log "install start: dmg=$DMG target=$TARGET"

bundle_ok() {
  local app="$1"
  [ -f "$app/Contents/Info.plist" ] || return 1
  local id
  id="$(/usr/bin/plutil -extract CFBundleIdentifier raw "$app/Contents/Info.plist" 2>/dev/null)" || return 1
  [ "$id" = "$BUNDLE_ID" ] || return 1
  [ -x "$app/Contents/Resources/launch.sh" ] || return 1
  [ -d "$app/Contents/MacOS" ] || return 1
  # The bundle's code signature must be intact: any file changed after the
  # release was signed (a tampered launcher, server or browser) fails here.
  /usr/bin/codesign --verify --deep --strict "$app" >>"$LOG" 2>&1 || return 1
  return 0
}

# --- Mount and verify the new bundle before touching the running app -------
MNT="$(/usr/bin/mktemp -d "\${TMPDIR:-/tmp}/roo-update.XXXXXX")" || fail "could not create a mount point"
if ! /usr/bin/hdiutil attach "$DMG" -nobrowse -readonly -noautoopen -mountpoint "$MNT" >>"$LOG" 2>&1; then
  /bin/rmdir "$MNT" 2>/dev/null || true
  MNT=""
  fail "could not mount the DMG"
fi
NEW_APP=""
if bundle_ok "$MNT/Roo.app"; then
  NEW_APP="$MNT/Roo.app"
else
  for candidate in "$MNT"/*.app; do
    if [ -d "$candidate" ] && bundle_ok "$candidate"; then NEW_APP="$candidate"; break; fi
  done
fi
[ -n "$NEW_APP" ] || fail "the DMG does not contain a valid Roo app ($BUNDLE_ID with Contents/Resources/launch.sh)"
log "new bundle verified: $NEW_APP"

# --- Quit Roo --------------------------------------------------------------
# Every Roo process runs from inside the bundle (browser, its helpers, the
# server, launch.sh), so the bundle path in a command line identifies them.
# The needle reaches awk through the environment: passed with -v it would sit
# on awk's own command line, and awk would find (and later kill) itself.
bundle_pids() {
  /bin/ps -axww -o pid= -o command= |
    ROO_NEEDLE="$1" ROO_SELF="$$" /usr/bin/awk '
      { pid = $1; sub(/^[ \\t]*[0-9]+[ \\t]+/, "")
        if (pid != ENVIRON["ROO_SELF"] && index($0, ENVIRON["ROO_NEEDLE"]) > 0) print pid }'
}

wait_until_gone() {
  local needle="$1" seconds="$2" i
  for ((i = 0; i < seconds * 4; i++)); do
    [ -z "$(bundle_pids "$needle")" ] && return 0
    /bin/sleep 0.25
  done
  [ -z "$(bundle_pids "$needle")" ]
}

BUNDLE_NEEDLE="$TARGET/Contents/"
BROWSER_NEEDLE="$TARGET/Contents/Resources/Browser.app/Contents/MacOS/"

# The value of one of the running browser's own switches. The profile path has
# spaces, so a value ends where the next switch starts.
browser_option() {
  /bin/ps -axww -o command= |
    ROO_NEEDLE="$BROWSER_NEEDLE" ROO_OPTION="--$1=" /usr/bin/awk '
      index($0, ENVIRON["ROO_NEEDLE"]) && (at = index($0, ENVIRON["ROO_OPTION"])) {
        value = substr($0, at + length(ENVIRON["ROO_OPTION"]))
        if (end = index(value, " --")) value = substr(value, 1, end - 1)
        print value
        exit
      }'
}

# Sends Browser.close to the browser's DevTools port, which saves the windows
# of every open profile. Fails when the port does not answer. The bytes are one
# WebSocket text frame: 33 characters, with an empty mask.
close_browser() {
  local port="$1" path
  case "$port" in '' | *[!0-9]*) return 1 ;; esac
  path="$(/usr/bin/curl -sf --noproxy '*' --max-time 3 "http://127.0.0.1:$port/json/version" |
    /usr/bin/sed -n 's|.*"webSocketDebuggerUrl": *"ws://[^/"]*\\(/[^"]*\\)".*|\\1|p')"
  [ -n "$path" ] || return 1
  (
    exec 3<>"/dev/tcp/127.0.0.1/$port" || exit 1
    printf 'GET %s HTTP/1.1\\r\\nHost: 127.0.0.1:%s\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Version: 13\\r\\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\\r\\n\\r\\n' "$path" "$port" >&3
    IFS= read -r -t 3 line <&3 || exit 1
    case "$line" in *' 101 '*) ;; *) exit 1 ;; esac
    while IFS= read -r -t 3 line <&3 && [ "$line" != $'\\r' ]; do :; done
    printf '\\201\\241\\000\\000\\000\\000{"id":1,"method":"Browser.close"}' >&3
    IFS= read -r -t 3 -n 1 line <&3
    exit 0
  ) 2>/dev/null
}

browser_pids="$(bundle_pids "$BROWSER_NEEDLE")"
PROFILE=""
if [ -n "$browser_pids" ]; then
  PROFILE="$(browser_option user-data-dir)"
  log "asking the browser to quit: $(echo $browser_pids)"
  if ! close_browser "$(browser_option remote-debugging-port)" ||
    ! wait_until_gone "$BROWSER_NEEDLE" "$CLOSE_GRACE"; then
    browser_pids="$(bundle_pids "$BROWSER_NEEDLE")"
    log "the browser did not close over DevTools, sending TERM: $(echo $browser_pids)"
    [ -z "$browser_pids" ] || kill -TERM $browser_pids 2>/dev/null || true
  fi
fi
if ! wait_until_gone "$BUNDLE_NEEDLE" "$QUIT_GRACE"; then
  rest="$(bundle_pids "$BUNDLE_NEEDLE")"
  log "still running after $QUIT_GRACE s, sending TERM: $(echo $rest)"
  kill -TERM $rest 2>/dev/null || true
  if ! wait_until_gone "$BUNDLE_NEEDLE" 10; then
    rest="$(bundle_pids "$BUNDLE_NEEDLE")"
    log "forcing quit: $(echo $rest)"
    kill -KILL $rest 2>/dev/null || true
    wait_until_gone "$BUNDLE_NEEDLE" 10 || fail "Roo did not quit; nothing was changed"
  fi
fi
log "Roo has quit"
if [ -n "$PROFILE" ] && [ -d "$PROFILE" ]; then
  : 2>/dev/null >"$PROFILE/restore-tabs-once" || log "could not mark the tabs for the next start"
fi

# --- Swap bundles ----------------------------------------------------------
if [ -e "$BACKUP" ]; then
  /bin/rm -rf "$BACKUP" || fail "could not remove the old backup $BACKUP"
fi
if ! /bin/mv "$TARGET" "$BACKUP"; then
  relaunch "$TARGET"
  fail "could not move the current app aside (permissions?)"
fi
log "current app moved to $BACKUP"

rollback() {
  log "rolling back: $1"
  /bin/rm -rf "$TARGET"
  if /bin/mv "$BACKUP" "$TARGET"; then
    log "previous app restored"
    relaunch "$TARGET"
  else
    log "ROLLBACK FAILED: the previous app is still at $BACKUP"
  fi
  fail "$1"
}

if ! "$DITTO" "$NEW_APP" "$TARGET" >>"$LOG" 2>&1; then
  rollback "copying the new app failed"
fi
bundle_ok "$TARGET" || rollback "the copied app failed verification"
/usr/bin/xattr -dr com.apple.quarantine "$TARGET" >/dev/null 2>&1 || true
# The copy keeps the old bundle path and id, so macOS keeps showing the old
# icon from its cache (the Dock kept 0.0.187's tiled panda after 0.0.190).
# A newer date and a forced re-registration make it read the new icon.
LSREGISTER=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
for bundle in "$TARGET" "$TARGET/Contents/Resources/Browser.app"; do
  [ -d "$bundle" ] || continue
  /usr/bin/touch "$bundle" >/dev/null 2>&1 || true
  [ -x "$LSREGISTER" ] && "$LSREGISTER" -f "$bundle" >/dev/null 2>&1 || true
done
log "new app installed at $TARGET"

detach_dmg
/bin/rm -f "$DMG"
write_result ok "installed"
relaunch "$TARGET"
log "install complete"
exit 0
`
