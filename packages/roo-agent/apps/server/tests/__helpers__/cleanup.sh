#!/usr/bin/env bash

# Cleanup script for Roo test resources
# Kills any running test processes and removes orphaned temp directories

set -e

echo "Cleaning up Roo test resources..."

# Test ports (from setup.ts defaults)
CDP_PORT=${CDP_PORT:-9005}
SERVER_PORT=${SERVER_PORT:-9105}
EXTENSION_PORT=${EXTENSION_PORT:-9305}

for port in $CDP_PORT $SERVER_PORT $EXTENSION_PORT; do
  case "$port" in
    9216|9311)
      echo "  Skipping installed Roo port $port"
      continue
      ;;
  esac
  pid=$(lsof -ti :$port 2>/dev/null || true)
  if [ -n "$pid" ]; then
    echo "  Killing process on port $port (PID: $pid)"
    kill -9 $pid 2>/dev/null || true
  fi
done

# Kill orphaned test browser processes (matches only Roo launched with
# a test user-data-dir — never the user's dev Roo)
orphan_pids=$(pgrep -f 'roo-test-' 2>/dev/null || true)
if [ -n "$orphan_pids" ]; then
  echo "  Killing orphaned test browser processes: $(echo "$orphan_pids" | tr '\n' ' ')"
  echo "$orphan_pids" | xargs kill -9 2>/dev/null || true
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
