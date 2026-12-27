#!/usr/bin/env bash

# Cleanup script for Roo test resources
# Kills only test-started processes and removes orphaned temp directories

set -e

echo "Cleaning up Roo test resources..."

# Test ports (from setup.ts defaults)
CDP_PORT=${CDP_PORT:-9005}
SERVER_PORT=${SERVER_PORT:-9105}
EXTENSION_PORT=${EXTENSION_PORT:-9305}

is_test_process() {
  printf '%s' "$1" | grep -Eq -e '--user-data-dir=[^ ]*(roo-test-|roo-concurrency-it-)|roo-server-config-'
}

for port in $CDP_PORT $SERVER_PORT $EXTENSION_PORT; do
  case "$port" in
    9216|9311)
      echo "  Skipping installed Roo port $port"
      continue
      ;;
  esac
  pids=$(lsof -ti :$port 2>/dev/null || true)
  for pid in $pids; do
    command=$(ps -p "$pid" -o command= 2>/dev/null || true)
    if is_test_process "$command"; then
      echo "  Killing test process on port $port (PID: $pid)"
      kill -9 "$pid" 2>/dev/null || true
    else
      echo "  Skipping process on port $port (PID: $pid): not started by tests"
    fi
  done
done

# Kill orphaned browser and server processes a test created (identified by the
# throwaway profile/config path in their command line, never an installed Roo)
orphan_pids=$(
  {
    pgrep -f 'user-data-dir=.*roo-test-' 2>/dev/null || true
    pgrep -f 'user-data-dir=.*roo-concurrency-it-' 2>/dev/null || true
    pgrep -f 'roo-server-config-' 2>/dev/null || true
  } | sort -u | tr '\n' ' '
)
if [ -n "$orphan_pids" ]; then
  echo "  Killing orphaned test Roo processes: $orphan_pids"
  for pid in $orphan_pids; do
    command=$(ps -p "$pid" -o command= 2>/dev/null || true)
    if is_test_process "$command"; then
      kill -9 "$pid" 2>/dev/null || true
    fi
  done
fi

# Clean up orphaned temp directories (created by browser.ts)
# Uses $TMPDIR which matches Node's os.tmpdir()
TEMP_DIR="${TMPDIR:-/tmp}"
temp_dirs=$(find "$TEMP_DIR" -maxdepth 1 -name "roo-test-*" -type d 2>/dev/null | wc -l | tr -d ' ')

if [ "$temp_dirs" -gt 0 ]; then
  echo "  Removing $temp_dirs orphaned temp directories"
  find "$TEMP_DIR" -maxdepth 1 -name "roo-test-*" -type d -exec rm -rf {} + 2>/dev/null || true
fi

echo "Cleanup complete"
