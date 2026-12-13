#!/bin/sh
# Stops the cloudflared process that start-tunnel.sh started, and nothing else.
set -eu
DIR="${FLEET_STATE_DIR:-$HOME/.local/state/tmux-fleet-viewer}"
PIDFILE="$DIR/cloudflared.pid"
if [ -f "$PIDFILE" ]; then
  PID="$(cat "$PIDFILE")"
  if kill -0 "$PID" 2>/dev/null && ps -p "$PID" -o comm= | grep -q cloudflared; then
    kill "$PID"
    echo "Stopped cloudflared (pid $PID)."
  else
    echo "cloudflared (pid $PID) does not run."
  fi
  rm -f "$PIDFILE"
else
  echo "No tunnel started by start-tunnel.sh."
fi
