/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The macOS install helper: a bash script the server writes next to the
 * downloaded DMG and spawns detached, because replacing Roo.app requires the
 * server (which lives inside that bundle) to be gone first.
 *
 *   while Roo is open:  mount DMG -> verify new Roo.app -> check permissions
 *                       and free space -> remove the old <bundle>.previous ->
 *                       ditto to <bundle>.new -> verify -> unmount
 *   then:               quit Roo (browser first, then anything left in the
 *                       bundle) -> exchange <bundle> and <bundle>.new in one
 *                       step -> keep the old one as <bundle>.previous -> open Roo
 *
 * Nobody may be left without Roo. Everything that takes long or is likely to
 * fail (a bad DMG, a full disk, a broken copy, missing permissions) happens
 * while Roo is still open, and then leaves it alone. Once Roo has been asked
 * to quit, every way out of the script, a signal included, goes through
 * on_exit, which leaves a complete app in place, writes down which one it is
 * and opens it.
 *
 * The script only touches the target bundle, its .new and .previous siblings,
 * the DMG, its own log, result and open-allowed files and the empty
 * restore-tabs-once marker in the browser's profile folders; nothing else in
 * ~/Library/Application Support/Roo (profile, database, logs) is read or
 * written.
 *
 * The marker is left once Roo has stopped, if its browser was open. launch.sh
 * (packaging/macos) removes it at the next start, of the new version or of the
 * old one after a failure, and has the browser reopen its windows and tabs.
 *
 * open-allowed, next to the script, tells launch.sh that Roo may be started
 * although the helper runs. It is missing only while the app is replaced.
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

REASON="the update stopped unexpectedly"
fail() {
  log "FAILED: $1"
  REASON="$1"
  exit 1
}

# ps writes accents as escapes unless it is told that they are UTF-8.
processes() { LC_ALL=en_US.UTF-8 /bin/ps -axww -o pid= -o command=; }

# Two installs can be started at once, for example from two profiles, and one
# would delete the copy the other is making. The link names the one that works;
# creating it either succeeds or not. One left by a killed helper is replaced.
CLAIM="\${0%/*}/install-running"
claim() {
  local holder i
  for i in 1 2 3; do
    if /bin/ln -s "$$" "$CLAIM" 2>/dev/null; then
      # Another one may have taken this link for the old one and replaced it.
      /bin/sleep 0.3
      [ "$(/usr/bin/readlink "$CLAIM")" = "$$" ]
      return
    fi
    holder="$(/usr/bin/readlink "$CLAIM")"
    case "$holder" in
      '' | *[!0-9]*) ;;
      *) [ "$(LC_ALL=en_US.UTF-8 /bin/ps -ww -o command= -p "$holder")" != "/bin/bash $0" ] || return 1 ;;
    esac
    /bin/rm -f "$CLAIM"
  done
}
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

# --- Roo's processes -------------------------------------------------------
# Every Roo process is a program inside the bundle (browser, its helpers, the
# server) or a shell that runs launch.sh from there. Only the app that is being
# updated counts, by its full path: another Roo on this Mac must not be closed
# or marked, whatever its folder is called. So the path has to be the program
# itself, the script right after a shell, or, while launch.sh waits for its
# lock, the first argument after the lines of its zsh script.
# The paths reach awk through the environment: passed with -v they would sit
# on awk's own command line, and awk would find (and later kill) itself.
# Prints the pid, a space and the command line.
app_processes() {
  processes | ROO_APP="$TARGET" ROO_PART="$1" ROO_SELF="$$" /usr/bin/awk '
    function runs(path,  at, before) {
      at = index($0, path)
      if (at < 2) return at
      before = substr($0, 1, at - 1)
      return before ~ /^([^ ]*\\/)?(sh|bash|zsh|node|bun) $/ || before ~ /^[^ ]*zsh -fc .*\\\\012 +$/
    }
    { pid = $1; sub(/^[ \\t]*[0-9]+[ \\t]+/, "")
      if (pid != ENVIRON["ROO_SELF"] &&
          (runs(ENVIRON["ROO_APP"] "/" ENVIRON["ROO_PART"]) ||
           runs(ENVIRON["ROO_APP"] ".previous/" ENVIRON["ROO_PART"]))) print pid " " $0 }'
}
bundle_pids() { app_processes "$1" | /usr/bin/awk '{ print $1 }'; }

wait_until_gone() {
  local part="$1" seconds="$2" i
  for ((i = 0; i < seconds * 4; i++)); do
    [ -z "$(bundle_pids "$part")" ] && return 0
    /bin/sleep 0.25
  done
  [ -z "$(bundle_pids "$part")" ]
}

BROWSER_PART="Contents/Resources/Browser.app/Contents/MacOS/"

# The profile folder of every open browser. The path has spaces, so it ends
# where the next switch or an address starts.
open_profiles() {
  app_processes "$BROWSER_PART" | /usr/bin/awk '
    !index($0, " --type=") && (at = index($0, " --user-data-dir=")) {
      profile = substr($0, at + 17)
      if (match(profile, / (--|[a-z]+:)/)) profile = substr(profile, 1, RSTART - 1)
      print profile
    }'
}

# The profiles that were open, one per line.
PROFILES=""
remember_profiles() {
  PROFILES="$PROFILES$(open_profiles)"$'\\n'
}

mark_tabs() {
  local profile
  [ "$MARKED" = "0" ] || return
  MARKED=1
  while IFS= read -r profile; do
    [ -n "$profile" ] && [ -d "$profile" ] || continue
    : 2>/dev/null >"$profile/restore-tabs-once" || log "could not mark the tabs of $profile for the next start"
  done <<<"$PROFILES"
}

# --- Leaving a working Roo behind ------------------------------------------
launchable() { [ -x "$1/Contents/Resources/launch.sh" ]; }

app_id() { /usr/bin/stat -f %d:%i "$1" 2>/dev/null; }
new_app_in_place() { [ -n "$NEW_ID" ] && launchable "$TARGET" && [ "$(app_id "$TARGET")" = "$NEW_ID" ]; }

# Makes sure an app is in place, whichever step was the last one.
restore_app() {
  launchable "$TARGET" && return 0
  [ -d "$BACKUP" ] || return 0
  if [ -e "$TARGET" ]; then
    /bin/rm -rf "$STAGED"
    /bin/mv "$TARGET" "$STAGED"
  fi
  if [ ! -e "$TARGET" ] && /bin/mv "$BACKUP" "$TARGET"; then
    log "previous app restored"
  else
    log "could not put the previous app back; it is at $BACKUP"
  fi
}

finish_install() {
  # After the exchange the old app has the name of the copy.
  if [ -d "$STAGED" ] && [ ! -e "$BACKUP" ]; then
    /bin/mv "$STAGED" "$BACKUP" || log "could not keep the previous app"
  fi
  # The copy keeps the old bundle path and id, so macOS keeps showing the old
  # icon from its cache (the Dock kept 0.0.187's tiled panda after 0.0.190).
  # A newer date and a forced re-registration make it read the new icon.
  local bundle lsregister=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
  for bundle in "$TARGET" "$TARGET/Contents/Resources/Browser.app"; do
    [ -d "$bundle" ] || continue
    /usr/bin/touch "$bundle" >/dev/null 2>&1 || true
    [ -x "$lsregister" ] && "$lsregister" -f "$bundle" >/dev/null 2>&1 || true
  done
  log "new app installed at $TARGET"
  /bin/rm -f "$DMG"
}

started() {
  local i
  for ((i = 0; i < 40; i++)); do
    [ -z "$(bundle_pids Contents/Resources/launch.sh)" ] || return 0
    [ -z "$(bundle_pids "$BROWSER_PART")" ] || return 0
    /bin/sleep 0.25
  done
  return 1
}

# The last step after Roo was asked to quit, whether the update worked or not.
reopen() {
  local app="$TARGET" user shell i
  if ! wait_until_gone "$BROWSER_PART" 10; then
    log "the browser is still open"
    return
  fi
  mark_tabs
  [ "$RELAUNCH" = "1" ] || return
  : 2>/dev/null >"$ALLOW_OPEN"
  if launchable "$TARGET"; then
    for i in 1 2 3; do
      if /usr/bin/open "$app" >/dev/null 2>&1; then
        started && return
        break
      fi
      /bin/sleep 1
    done
    log "macOS did not open $app; starting it directly"
  else
    # Opening a folder that is not named .app would only show it in Finder.
    app="$BACKUP"
    log "starting the previous app from $app"
  fi
  # What macOS sets for an opened app, and this script was started without.
  user="$(/usr/bin/id -un)"
  shell="$(/usr/bin/dscl . -read "/Users/$user" UserShell 2>/dev/null | /usr/bin/awk '{ print $2 }')"
  USER="$user" LOGNAME="$user" SHELL="\${shell:-/bin/zsh}" /usr/bin/nohup "$app/Contents/Resources/launch.sh" </dev/null >/dev/null 2>&1 &
  started || log "could not start $app"
}

# --- Start -------------------------------------------------------------------
if ! claim; then
  log "another install is already running; leaving it to that one"
  exit 0
fi

STAGED=""
NEW_ID=""
CLOSING=0
MARKED=0
ALLOW_OPEN="\${0%/*}/open-allowed"
: 2>/dev/null >"$ALLOW_OPEN"
# Whatever happens now, an older result would say something else.
[ -z "$RESULT" ] || /bin/rm -f "$RESULT"

on_exit() {
  local status="$?"
  trap : TERM INT HUP
  detach_dmg
  # An app is missing only if an earlier update was cut off.
  if [ -n "$STAGED" ] && { [ "$CLOSING" = "1" ] || [ -z "$(bundle_pids Contents/)" ]; }; then
    restore_app
  fi
  # What is on the disk counts, not how far the script got.
  if new_app_in_place; then
    status=0
    finish_install
    write_result ok "installed"
    log "install complete"
  else
    write_result failed "$REASON"
  fi
  [ "$CLOSING" = "0" ] || reopen
  [ -z "$STAGED" ] || /bin/rm -rf "$STAGED"
  [ "$(/usr/bin/readlink "$CLAIM")" != "$$" ] || /bin/rm -f "$CLAIM"
  exit "$status"
}
trap on_exit EXIT
trap 'fail "the update was interrupted"' TERM INT HUP

# --- Validate inputs -------------------------------------------------------
[ -n "$DMG" ] && [ -f "$DMG" ] || fail "DMG not found: $DMG"
TARGET="\${TARGET%/}"
# Processes show the real folders, so a link has to be followed.
if [ -d "$TARGET" ]; then TARGET="$(cd "$TARGET" && pwd -P)"; fi
case "$TARGET" in
  /*.app) ;;
  *) fail "target is not an absolute .app path: $TARGET" ;;
esac
case "$TARGET" in
  *"/Library/Application Support/"*) fail "refusing a target inside Application Support: $TARGET" ;;
esac
BACKUP="$TARGET.previous"
# Only the backup is there when an earlier update was cut off between two
# renames; Roo may even be running from it.
[ -d "$TARGET" ] || [ -d "$BACKUP" ] || fail "target app does not exist: $TARGET"
log "install start: dmg=$DMG target=$TARGET"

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

# --- Copy it next to the running app ----------------------------------------
FOLDER="\${TARGET%/*}"
[ -w "$FOLDER" ] || fail "no permission to change apps in $FOLDER"
case "$(/bin/ls -ldO "$TARGET" 2>/dev/null | /usr/bin/awk '{ print $5 }')" in
  *chg* | *appnd*) fail "$TARGET is locked; unlock it in its Get Info window" ;;
esac

kilobytes() { /usr/bin/du -sk "$1" 2>/dev/null | /usr/bin/awk '{ print $1 }'; }
needed="$(kilobytes "$NEW_APP")"
available="$(/bin/df -kP "$FOLDER" | /usr/bin/awk 'NR == 2 { print $4 }')"
[ ! -d "$TARGET" ] || [ ! -e "$BACKUP" ] || available=$((available + $(kilobytes "$BACKUP")))
# Roo is open and needs some room to go on saving.
if [ "$available" -lt $((needed + 102400)) ]; then
  fail "not enough free space: the update needs $(((needed + 102400) / 1024)) MB"
fi

if [ -d "$TARGET" ] && [ -e "$BACKUP" ]; then
  /bin/rm -rf "$BACKUP" 2>>"$LOG" || fail "could not remove the old backup $BACKUP; delete it and try again"
fi
STAGED="$TARGET.new"
/bin/rm -rf "$STAGED" 2>>"$LOG" || fail "could not remove $STAGED; delete it and try again"
"$DITTO" "$NEW_APP" "$STAGED" >>"$LOG" 2>&1 || fail "copying the new app failed"
bundle_ok "$STAGED" || fail "the copied app failed verification"
/usr/bin/xattr -dr com.apple.quarantine "$STAGED" >/dev/null 2>&1 || true
detach_dmg
NEW_ID="$(app_id "$STAGED")"
log "new app copied to $STAGED"

# --- Quit Roo ---------------------------------------------------------------
CLOSING=1
/bin/rm -f "$ALLOW_OPEN"
remember_profiles
# TERM, not DevTools' Browser.close: that one is the ordinary Quit, which asks
# about running downloads, and nothing works until somebody answers. After TERM
# the browser saves its windows and ends without a question.
rest="$(bundle_pids "$BROWSER_PART")"
log "asking the browser to quit: $(echo $rest)"
[ -z "$rest" ] || kill -TERM $rest 2>/dev/null || true
if ! wait_until_gone Contents/ "$QUIT_GRACE"; then
  remember_profiles
  rest="$(bundle_pids Contents/)"
  log "still running after $QUIT_GRACE s, sending TERM: $(echo $rest)"
  [ -z "$rest" ] || kill -TERM $rest 2>/dev/null || true
  if ! wait_until_gone Contents/ 10; then
    rest="$(bundle_pids Contents/)"
    log "forcing quit: $(echo $rest)"
    [ -z "$rest" ] || kill -KILL $rest 2>/dev/null || true
    wait_until_gone Contents/ 10 || fail "Roo did not quit; nothing was changed"
  fi
fi
log "Roo has quit"

# Before the swap, so that the tabs are safe even if the script is killed.
mark_tabs

# --- Swap bundles -----------------------------------------------------------
# renameatx_np(AT_FDCWD, ..., RENAME_SWAP) exchanges the two apps in one step,
# so there is a Roo.app at every moment. A disk that cannot do that gets two
# renames. on_exit does the rest.
swap_apps() {
  /usr/bin/perl -e 'exit(syscall(488, -2, $ARGV[0], -2, $ARGV[1], 2) == 0 ? 0 : 1)' "$STAGED" "$TARGET" 2>/dev/null
}
if [ ! -d "$TARGET" ] || ! swap_apps; then
  if [ -e "$TARGET" ]; then
    [ ! -e "$BACKUP" ] && /bin/mv "$TARGET" "$BACKUP" || fail "could not move the current app aside"
  fi
  /bin/mv "$STAGED" "$TARGET" || fail "could not move the new app into place"
fi
new_app_in_place || fail "the new app is not in place"
exit 0
`
