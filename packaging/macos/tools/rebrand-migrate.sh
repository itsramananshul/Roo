#!/bin/bash
#
# One-time migration of an installed Roo from the BrowserOS-branded browser
# (bundle id com.browseros.BrowserClaw, "BrowserOS neo") to the rebranded one
# (com.roo.browser.navigator, "Roo Navigator") built by build-macos.sh.
#
#   rebrand-migrate.sh /Volumes/Roo/Roo.app      # the new Roo.app (e.g. from the DMG)
#
# NOT RUN BY ANYONE YET. Read it first. It is written to be safe to run twice:
# every step checks the current state and skips what is already done.
#
# What it does, in order:
#   1. Quits Roo (browser, launcher and local server).
#   2. Creates ~/Library/Application Support/Roo/backups/<timestamp>/ and a log.
#   3. Counts the cookies the CURRENT browser can decrypt, on a throwaway copy
#      of the profile's Cookies file (the real profile is never opened).
#   4. Copies the cookie/password encryption key from the keychain item
#      "BrowserClaw Safe Storage" to a new item "Roo Browser Safe Storage"
#      (the name the rebranded browser asks for). The key goes from one
#      `security` process to the other through a pipe: never echoed, logged,
#      written to a file or put on a command line. macOS asks once whether
#      `security` may read the old item: click "Always Allow" (or "Allow").
#   5. Moves the old Roo.app into the backup folder and installs the new one.
#   6. VERIFICATION GATE: counts cookies again with the NEW browser on a fresh
#      copy of the Cookies file. It must be non-zero and equal to step 3.
#      On failure everything is rolled back: the new keychain item is deleted,
#      the old app is put back, and the old keychain item was never touched.
#   7. Only after a passed gate: migrates the browser's macOS preferences to the
#      new bundle id, deletes the old keychain item, and removes the folders
#      that carry the old name (crash dumps, URL-session caches).
#
# Not touched: the profile itself (~/Library/Application Support/Roo/profile),
# saved passwords, history, extensions. The rebranded browser keeps using the
# same profile folder; only the keychain entry and the app change.

set -euo pipefail
set +x   # never trace: the key passes through variables in step 4

NEW_APP="${1:-}"
APP="${ROO_APP:-/Applications/Roo.app}"
# Sandbox testing only (throwaway HOME + throwaway keychain): ROO_APP and
# ROO_KEYCHAIN point elsewhere, ROO_MIGRATE_SANDBOX=1 skips quitting running
# apps by bundle id and unlocks the partition step with the throwaway keychain's
# password. Leave all three unset for the real migration.
SANDBOX="${ROO_MIGRATE_SANDBOX:-0}"
DATA_ROOT="$HOME/Library/Application Support/Roo"
PROFILE_DIR="${ROO_PROFILE_DIR:-$DATA_ROOT/profile}"
STAMP="$(date '+%Y%m%d-%H%M%S')"
BACKUP="$DATA_ROOT/backups/$STAMP"
LOG="$BACKUP/migrate.log"

OLD_ID="com.browseros.BrowserClaw"
NEW_ID="com.roo.browser.navigator"
OLD_SVC="BrowserClaw Safe Storage";  OLD_ACCT="BrowserClaw"
NEW_SVC="Roo Browser Safe Storage";  NEW_ACCT="Roo Browser"
LOGIN_KC="${ROO_KEYCHAIN:-$HOME/Library/Keychains/login.keychain-db}"

say()  { printf '%s\n' "$*"; [ -d "$BACKUP" ] && printf '[%s] %s\n' "$(date '+%H:%M:%S')" "$*" >> "$LOG"; return 0; }
die()  { say "ERROR: $*"; exit 1; }
browser_id() { /usr/bin/plutil -extract CFBundleIdentifier raw "$1/Contents/Resources/Browser.app/Contents/Info.plist" 2>/dev/null || true; }
browser_bin() { local b="$1/Contents/Resources/Browser.app"; printf '%s/Contents/MacOS/%s' "$b" "$(/usr/bin/plutil -extract CFBundleExecutable raw "$b/Contents/Info.plist")"; }
has_item() { /usr/bin/security find-generic-password -s "$1" -a "$2" "$LOGIN_KC" >/dev/null 2>&1; }   # attributes only, no secret

# --- 0. preconditions ---------------------------------------------------------
[ "$(id -u)" -ne 0 ] || die "Run as yourself, not root (the keychain is per user)."
command -v node >/dev/null 2>&1 || die "node is needed for the cookie check (it talks to the browser's debugging port)."
installed_id="$(browser_id "$APP")"

if [ "$installed_id" = "$NEW_ID" ] && has_item "$NEW_SVC" "$NEW_ACCT" && ! has_item "$OLD_SVC" "$OLD_ACCT"; then
  MIGRATED=1   # an earlier run finished the keychain and app steps
else
  MIGRATED=0
  [ -n "$NEW_APP" ] && [ -d "$NEW_APP" ] || die "Usage: $0 /path/to/new/Roo.app"
  [ "$(browser_id "$NEW_APP")" = "$NEW_ID" ] || die "$NEW_APP is not the rebranded build (browser id $(browser_id "$NEW_APP"))."
  /usr/bin/codesign --verify --deep --strict "$NEW_APP" || die "$NEW_APP fails code-signature verification."
fi

mkdir -p "$BACKUP"; chmod 700 "$DATA_ROOT/backups" "$BACKUP"
say "Backup folder: $BACKUP"

# --- 1. quit Roo ----------------------------------------------------------------
quit_roo() {
  [ "$SANDBOX" = 1 ] || {
  /usr/bin/osascript -e "tell application id \"$OLD_ID\" to quit" >/dev/null 2>&1 || true
  /usr/bin/osascript -e "tell application id \"$NEW_ID\" to quit" >/dev/null 2>&1 || true
  }
  for _ in $(seq 1 60); do
    /usr/bin/pgrep -f "$APP/Contents/Resources/Browser.app/Contents/MacOS/" >/dev/null 2>&1 || break
    sleep 0.5
  done
  /usr/bin/pgrep -f "$APP/Contents/Resources/Browser.app/Contents/MacOS/" >/dev/null 2>&1 &&
    die "Roo's browser is still running; quit it and run this again."
  /usr/bin/pkill -f "$APP/Contents/Resources/launch.sh" >/dev/null 2>&1 || true
  /usr/bin/pkill -f "$APP/Contents/Resources/server/resources/bin/" >/dev/null 2>&1 || true
}
say "Quitting Roo"
quit_roo

# --- cookie counter (throwaway profile copy, headless, no extensions) ------------
# Prints how many cookies the given browser decrypts from a COPY of the real
# Cookies file. The copy is deleted right after. Undecryptable cookies are
# dropped by Chromium on load, so a key mismatch shows up as a lower count.
count_cookies() {
  local bin="$1" tag="$2" port tmp pid n
  tmp="$BACKUP/verify-$tag"; rm -rf "$tmp"; mkdir -p "$tmp/Default"; chmod 700 "$tmp"
  cp "$PROFILE_DIR/Default/Cookies" "$tmp/Default/Cookies"
  [ -f "$PROFILE_DIR/Default/Cookies-journal" ] && cp "$PROFILE_DIR/Default/Cookies-journal" "$tmp/Default/"
  printf '%s' '{"browseros":{"onboarding_completed":true},"roo":{"onboarding_completed":true},"profile":{"default_content_setting_values":{"notifications":2}}}' > "$tmp/Default/Preferences"
  port=9399; while /usr/bin/nc -z 127.0.0.1 "$port" >/dev/null 2>&1; do port=$((port + 1)); done
  "$bin" --headless=new "--user-data-dir=$tmp" "--remote-debugging-port=$port" --no-first-run \
    --no-default-browser-check --disable-extensions --disable-notifications --deny-permission-prompts --disable-updates --disable-sync \
    --disable-browseros-server --disable-browseros-server-updater --browseros-extensions-url=about:blank \
    --disable-roo-server --disable-roo-server-updater --roo-extensions-url=about:blank \
    >/dev/null 2>&1 &
  pid=$!
  for _ in $(seq 1 120); do
    /usr/bin/curl -sf --max-time 1 "http://127.0.0.1:$port/json/version" >/dev/null 2>&1 && break; sleep 0.25
  done
  n="$(node -e '
    const port = process.argv[1];
    (async () => {
      const v = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      const ws = new WebSocket(v.webSocketDebuggerUrl);
      await new Promise(r => ws.onopen = r);
      const call = (id, method) => new Promise(r => { ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id === id) r(m); }; ws.send(JSON.stringify({ id, method })); });
      const res = await call(1, "Storage.getCookies");
      process.stdout.write(String(res.result ? res.result.cookies.length : -1));
      await call(2, "Browser.close").catch(() => {});
      process.exit(0);
    })().catch(() => { process.stdout.write("-1"); process.exit(0); });' "$port" 2>/dev/null || echo -1)"
  for _ in $(seq 1 40); do kill -0 "$pid" 2>/dev/null || break; sleep 0.25; done
  kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true
  rm -rf "$tmp"        # holds a copy of the cookie database: never keep it
  printf '%s' "$n"
}

if [ "$MIGRATED" -eq 1 ]; then
  say "Keychain and app were migrated by an earlier run; skipping steps 3-6."
else
  [ -f "$PROFILE_DIR/Default/Cookies" ] || die "No Cookies file in $PROFILE_DIR/Default; nothing to verify against."

  # --- 3. baseline with the current browser -------------------------------------
  if [ "$installed_id" = "$OLD_ID" ]; then
    say "Counting cookies the current browser can decrypt (throwaway copy)"
    BEFORE="$(count_cookies "$(browser_bin "$APP")" before)"
    say "Before: $BEFORE cookies"
    [ "$BEFORE" -gt 0 ] 2>/dev/null || die "The current browser decrypted $BEFORE cookies; refusing to migrate without a baseline."
    echo "$BEFORE" > "$BACKUP/cookie-count-before"
  elif [ -f "$(ls -d "$DATA_ROOT"/backups/*/cookie-count-before 2>/dev/null | tail -n 1)" ]; then
    BEFORE="$(cat "$(ls -d "$DATA_ROOT"/backups/*/cookie-count-before | tail -n 1)")"
    say "Using the baseline from an interrupted earlier run: $BEFORE cookies"
  else
    die "Installed browser is $installed_id and no baseline exists; restore the old Roo.app and run again."
  fi

  # --- 4a. read the old key (one macOS prompt) ----------------------------------
  # The old item is the source of truth while it exists. A "Roo Browser" item
  # can already exist if the new browser was started before this script (it
  # then made its own random key, which cannot read the old cookies); it is
  # replaced below.
  has_item "$OLD_SVC" "$OLD_ACCT" || die "Keychain item \"$OLD_SVC\" not found; nothing to migrate."
  if true; then
    say "Reading \"$OLD_SVC\". macOS will ask whether 'security' may use it: click Always Allow (or Allow)."
    OLD_KEY="$(/usr/bin/security find-generic-password -s "$OLD_SVC" -a "$OLD_ACCT" -w "$LOGIN_KC")" ||
      die "Could not read \"$OLD_SVC\" (access denied?). Nothing was changed."
    # Chromium stores a base64 key; anything else is not what we expect.
    [[ "$OLD_KEY" =~ ^[A-Za-z0-9+/=]{16,128}$ ]] || { OLD_KEY=""; die "Unexpected key format in \"$OLD_SVC\". Nothing was changed."; }
  fi

  # --- 5. swap the app ------------------------------------------------------------
  if [ "$installed_id" = "$OLD_ID" ]; then
    say "Moving the old Roo.app to the backup folder"
    mv "$APP" "$BACKUP/Roo.app"
  fi
  if [ "$(browser_id "$APP")" != "$NEW_ID" ]; then
    say "Installing $NEW_APP"
    /usr/bin/ditto "$NEW_APP" "$APP"
    /usr/bin/xattr -dr com.apple.quarantine "$APP" 2>/dev/null || true
  fi
  NEW_BROWSER="$APP/Contents/Resources/Browser.app"

  rollback() {
    say "ROLLING BACK"
    OLD_KEY=""
    /usr/bin/security delete-generic-password -s "$NEW_SVC" -a "$NEW_ACCT" "$LOGIN_KC" >/dev/null 2>&1 || true
    if [ -d "$BACKUP/Roo.app" ]; then
      rm -rf "$APP"
      mv "$BACKUP/Roo.app" "$APP"
    fi
    say "Rolled back: old Roo.app restored, new keychain item removed, old keychain item untouched."
  }

  # --- 4b. write the new item ---------------------------------------------------
  if [ -n "$OLD_KEY" ]; then
    if has_item "$NEW_SVC" "$NEW_ACCT"; then
      say "Replacing an existing \"$NEW_SVC\" item (not made from the old key)"
      /usr/bin/security delete-generic-password -s "$NEW_SVC" -a "$NEW_ACCT" "$LOGIN_KC" >/dev/null 2>&1 || true
    fi
    say "Creating \"$NEW_SVC\" for the new browser"
    # `security -i` reads the command from the pipe, so the key is never in argv
    # (ps) and never on disk. -T lets the new browser read it without a prompt.
    if ! printf 'add-generic-password -U -s "%s" -a "%s" -T "%s" -w "%s"\n' \
          "$NEW_SVC" "$NEW_ACCT" "$NEW_BROWSER" "$OLD_KEY" | /usr/bin/security -i -q >/dev/null 2>&1 ||
       ! has_item "$NEW_SVC" "$NEW_ACCT"; then
      OLD_KEY=""; rollback; die "Could not create \"$NEW_SVC\"."
    fi
  fi
  OLD_KEY=""
  # Items made by `security` only admit Apple tools until the partition list
  # names the app. This asks for your login password here in the terminal;
  # if you skip it (Ctrl-C or wrong password), macOS asks once in a dialog when
  # the browser first starts instead (enter the password, click Always Allow).
  # Roo's own browser build runs "Roo Browser" behind the bundle's launcher; that
  # executable is the one that reads the key, so allow both.
  partitions="apple-tool:,apple:"
  for exe in "$NEW_BROWSER" "$NEW_BROWSER/Contents/MacOS/Roo Browser"; do
    [ -e "$exe" ] || continue
    cd_hash="$(/usr/bin/codesign -dvvv "$exe" 2>&1 | sed -n 's/^CDHash=//p')"
    [ -n "$cd_hash" ] && partitions="$partitions,cdhash:$cd_hash"
  done
  say "Allowing the new browser ($partitions) to use the key. Enter your Mac login password if asked."
  kpass=(); [ "$SANDBOX" = 1 ] && kpass=(-k "$ROO_SANDBOX_KC_PASSWORD")
  /usr/bin/security set-generic-password-partition-list -S "$partitions" \
    ${kpass[@]+"${kpass[@]}"} -s "$NEW_SVC" -a "$NEW_ACCT" "$LOGIN_KC" >/dev/null ||
    say "Partition list not updated; expect one keychain dialog on the first start."

  # --- 6. verification gate -------------------------------------------------------
  say "Counting cookies the NEW browser can decrypt (throwaway copy)"
  AFTER="$(count_cookies "$(browser_bin "$APP")" after)"
  say "After: $AFTER cookies (before: $BEFORE)"
  if ! [ "$AFTER" -gt 0 ] 2>/dev/null || [ "$AFTER" -ne "$BEFORE" ]; then
    rollback
    die "Verification failed ($AFTER of $BEFORE cookies readable). Everything was rolled back."
  fi
  say "Verification passed."

  # --- 7a. retire the old keychain item (only after a passed gate) ----------------
  if has_item "$OLD_SVC" "$OLD_ACCT"; then
    /usr/bin/security delete-generic-password -s "$OLD_SVC" -a "$OLD_ACCT" "$LOGIN_KC" >/dev/null 2>&1 &&
      say "Deleted the old keychain item \"$OLD_SVC\"."
  fi
fi

# --- 7b. macOS preferences of the browser -------------------------------------------
# NSUserDefaults of the browser (window/Dock state, last run path). Exported to
# the backup, imported under the new id if that domain does not exist yet.
OLD_PLIST="$HOME/Library/Preferences/$OLD_ID.plist"
if [ -f "$OLD_PLIST" ]; then
  /usr/bin/defaults export "$OLD_ID" "$BACKUP/$OLD_ID.plist"
  if ! /usr/bin/defaults read "$NEW_ID" >/dev/null 2>&1; then
    /usr/bin/defaults import "$NEW_ID" "$BACKUP/$OLD_ID.plist"
    /usr/bin/defaults delete "$NEW_ID" LastRunAppBundlePath >/dev/null 2>&1 || true
    say "Imported browser preferences into $NEW_ID"
  fi
  /usr/bin/defaults delete "$OLD_ID" >/dev/null 2>&1 || true
  rm -f "$OLD_PLIST"
  say "Removed $OLD_PLIST (copy in backup)"
fi

# --- 7c. folders named after the old browser ------------------------------------------
retire() {   # retire <path> <what it is> <keep-copy: yes|no>
  local p="$1" what="$2" keep="$3"
  [ -e "$p" ] || return 0
  say "Removing $p ($what). Contents:"
  (cd "$(dirname "$p")" && /usr/bin/find "$(basename "$p")" -print | sed 's/^/    /') >> "$LOG" 2>&1 || true
  if [ "$keep" = yes ]; then
    /usr/bin/ditto -c -k --keepParent "$p" "$BACKUP/$(basename "$(dirname "$p")")-$(basename "$p").zip"
  fi
  rm -rf "$p"
}
# Crashpad database and metrics of the BrowserOS crash reporter (dumps only).
retire "$HOME/Library/Application Support/BrowserClaw" "BrowserOS crash reporter database" no
# CFNetwork's per-app HSTS/cookie store, made by the old app's native URL
# requests (Sparkle update checks), and WebKit's per-app content-rule cache.
retire "$HOME/Library/HTTPStorages/$OLD_ID" "URL session storage of the old bundle id" yes
retire "$HOME/Library/WebKit/$OLD_ID" "WebKit cache of the old bundle id" yes
retire "$HOME/Library/Saved Application State/$OLD_ID.savedState" "window restore state" yes
retire "$HOME/Library/Caches/$OLD_ID" "cache of the old bundle id" no
for f in "$HOME/Library/Application Support/CrashReporter/BrowserOS neo_"*.plist; do
  retire "$f" "macOS crash-reporter bookkeeping for the old process name" no
done

# --- 7d. TODO hooks -------------------------------------------------------------------
# ~/.browseros is the agent server's folder (tool output, caches). Move it only
# once the server ships the Roo location; until then the server still reads it.
#   TODO(server-rebrand): when the server supports ROO_DIR (or similar), do:
#     [ -d "$HOME/.browseros" ] && [ ! -e "$NEW_SERVER_DIR" ] && mv "$HOME/.browseros" "$NEW_SERVER_DIR"
if [ -d "$HOME/.browseros" ]; then
  say "Left ~/.browseros in place: the agent server still uses it (TODO server rebrand)."
fi
# ~/.browserclaw holds the old BrowserClaw server's data (its database, replays,
# screenshots, logs) and the old browser's installation id. Roo does not use it,
# but it is your data, so it is not deleted here.
if [ -d "$HOME/.browserclaw" ]; then
  say "Left ~/.browserclaw in place (old BrowserClaw server data, $(du -sh "$HOME/.browserclaw" | cut -f1)). Delete it yourself if you do not need it."
fi

say "Done. Start Roo normally. Backup and log: $BACKUP"
