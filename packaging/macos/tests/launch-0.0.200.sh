#!/bin/bash
# Starts the Roo browser and its local agent server, and keeps the server
# alive for as long as the browser window is open. Roo.app runs this script.
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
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

exec >>"$LOG_DIR/launcher.log" 2>&1
echo "[$(date '+%Y-%m-%d %H:%M:%S')] launch"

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

SERVER_PORT="$(free_port "$SERVER_PORT")" || { echo "No free server port."; exit 1; }
CDP_PORT="$(free_port "$CDP_PORT")" || { echo "No free debugging port."; exit 1; }

show_error() {
  /usr/bin/osascript -e "display dialog \"$1\" buttons {\"OK\"} default button 1 with title \"Roo\" with icon stop" >/dev/null 2>&1 || true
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
if /usr/bin/pgrep -f "user-data-dir=$PROFILE_DIR" >/dev/null 2>&1; then
  take_pending_urls
  if [ "${#OPEN_URLS[@]}" -gt 0 ]; then
    /usr/bin/open -a "$BROWSER_APP" "${OPEN_URLS[@]}"
  else
    /usr/bin/open "$BROWSER_APP"
  fi
  exit 0
fi
take_pending_urls

# A server left behind by an earlier session still holds its port.
/usr/bin/pkill -f "$SERVER_BIN" >/dev/null 2>&1 || true
/usr/bin/pkill -f "$LEGACY_SERVER_BIN" >/dev/null 2>&1 || true

if [ "1" = "1" ]; then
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

CHROMIUM_VERSION="$(/bin/ls "$FRAMEWORK_DIR/Versions" | /usr/bin/grep -v '^Current$' | /usr/bin/head -n 1)"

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
  ${OPEN_URLS[@]+"${OPEN_URLS[@]}"} &
BROWSER_PID=$!

cdp_ready=0
for ((i = 0; i < 240; i++)); do
  if ! kill -0 "$BROWSER_PID" 2>/dev/null; then break; fi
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
cat > "$DATA_ROOT/server.config.json" <<EOF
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
    "roo_version": "0.0.200",
    "chromium_version": "$CHROMIUM_VERSION"
  }
}
EOF

# Requests from Roo's panel carry this origin; passing it keeps the server's
# allowlist explicit whichever server build is bundled.
ROO_EXTENSION_ORIGIN="chrome-extension://iabchgbhjfnkjmbmhcncfjmjbdiomica"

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
  warm_acp_adapter codex-acp '@agentclientprotocol/codex-acp@^2.13.0'
) >/dev/null 2>&1 &

# ROO_DIR keeps the server's state (db/roo.sqlite, moved once from
# db/browseros.sqlite by the server) under Roo's data root.
start_server() {
  NODE_ENV=production ROO_DIR="$DATA_DIR" \
    ROO_TRUSTED_ORIGINS="${ROO_TRUSTED_ORIGINS:-$ROO_EXTENSION_ORIGIN}" \
    "$SERVER_BIN" --config "$DATA_ROOT/server.config.json" >>"$LOG_DIR/server.log" 2>&1 &
  SERVER_PID=$!
}
start_server

healthy=0
for ((i = 0; i < 120; i++)); do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then break; fi
  if /usr/bin/curl -sf --max-time 1 "http://127.0.0.1:$SERVER_PORT/health" >/dev/null 2>&1; then
    healthy=1
    break
  fi
  /bin/sleep 0.25
done
if [ "$healthy" -ne 1 ]; then
  kill "$SERVER_PID" 2>/dev/null || true
  show_error "Roo could not start its local server on port $SERVER_PORT. See $LOG_DIR/server.log."
  exit 1
fi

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
    /bin/sleep 0.25
  done
  if [ "$extension_ready" -eq 1 ]; then
    setup_url="${extension_prefix}app.html%23/onboarding/ai"
    for ((i = 0; i < 120; i++)); do
      if /usr/bin/curl -sf --max-time 2 -X PUT "http://127.0.0.1:$CDP_PORT/json/new?$setup_url" >/dev/null 2>&1; then
        : > "$SETUP_MARKER"
        break
      fi
      /bin/sleep 0.25
    done
  fi
fi

cleanup() {
  if [ -n "${SERVER_PID:-}" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 0' INT TERM

# chrome://restart and Relaunch replace the browser process: a relauncher
# starts a new browser with the same arguments, so the first PID alone does
# not tell whether Roo is still open.
browser_running() {
  kill -0 "$BROWSER_PID" 2>/dev/null ||
    /usr/bin/pgrep -f "user-data-dir=$PROFILE_DIR" >/dev/null 2>&1
}

# Keep the server up for as long as the browser is open. If it exits, every
# task in every tab loses its agent, so start it again; interrupted runs
# resume on their own. Restarts back off, and a server that keeps dying is
# reported once instead of restarted forever.
restarts=0
last_restart=0
while browser_running; do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    now="$(/bin/date +%s)"
    if [ $((now - last_restart)) -gt 600 ]; then restarts=0; fi
    restarts=$((restarts + 1))
    if [ "$restarts" -gt 5 ]; then
      show_error "Roo's local server keeps stopping. See $LOG_DIR/server.log."
      while browser_running; do /bin/sleep 2; done
      break
    fi
    echo "[$(/bin/date '+%Y-%m-%d %H:%M:%S')] server exited; restarting (attempt $restarts)"
    /bin/sleep "$restarts"
    last_restart="$now"
    start_server
  fi
  /bin/sleep 2
done
