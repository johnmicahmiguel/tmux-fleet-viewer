#!/bin/sh
# Opt-in: opens a Cloudflare quick tunnel to the viewer, so a phone can reach it.
#
# Remote access must be on in the server first (it is off by default):
#   scripts/install-launchagent.sh --remote     (LaunchAgent)
#   bun src/server.ts --remote                  (by hand)
# With remote access on, every request through the tunnel needs the access key.
#
# This script runs cloudflared in the background (not in tmux), reads the new
# trycloudflare hostname, writes it to the allowed-hosts file in the state
# folder and restarts the LaunchAgent so the server accepts that host. The
# hostname changes each time cloudflared starts. Nothing starts at login.
# Stop with: scripts/stop-tunnel.sh
set -eu

PORT="${PORT:-4747}"
LABEL="${FLEET_LABEL:-com.tmux-fleet-viewer}"
DIR="${FLEET_STATE_DIR:-$HOME/.local/state/tmux-fleet-viewer}"
LOG="$DIR/cloudflared.log"
PIDFILE="$DIR/cloudflared.pid"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

command -v cloudflared >/dev/null || { echo "cloudflared not found (brew install cloudflared)" >&2; exit 1; }
mkdir -p "$DIR"; chmod 700 "$DIR"

AGENT=0
if [ -f "$PLIST" ]; then
  AGENT=1
  if ! plutil -extract EnvironmentVariables.FLEET_REMOTE raw "$PLIST" 2>/dev/null | grep -qx 1; then
    echo "Remote access is off in the LaunchAgent, so the server would refuse the tunnel." >&2
    echo "Turn it on with: scripts/install-launchagent.sh --remote" >&2
    exit 1
  fi
fi

running() { [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null && ps -p "$(cat "$PIDFILE")" -o comm= | grep -q cloudflared; }

if running; then
  echo "cloudflared already runs (pid $(cat "$PIDFILE")): using its hostname"
else
  : > "$LOG"; chmod 600 "$LOG"
  nohup cloudflared tunnel --no-autoupdate --url "http://127.0.0.1:$PORT" >>"$LOG" 2>&1 &
  echo $! > "$PIDFILE"
fi

HOST=""
i=0
while [ $i -lt 60 ]; do
  HOST="$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' "$LOG" 2>/dev/null | grep -v '//api\.' | tail -n 1 | sed 's|https://||')" || true
  [ -n "$HOST" ] && break
  i=$((i + 1)); sleep 1
done
[ -n "$HOST" ] || { echo "no trycloudflare hostname after 60 s, see $LOG" >&2; exit 1; }

# Keep other hosts, replace any old trycloudflare host.
FILE="$DIR/allowed-hosts"
TMP="$FILE.tmp"
{ [ -f "$FILE" ] && grep -v 'trycloudflare\.com' "$FILE" || true; echo "$HOST"; } > "$TMP"
mv "$TMP" "$FILE"; chmod 600 "$FILE"

if [ "$AGENT" = 1 ]; then
  launchctl kickstart -k "gui/$(id -u)/$LABEL"
  sleep 1
else
  echo "No LaunchAgent found: restart your server with --remote so it reads the new host."
fi
echo
echo "WARNING: the viewer is now reachable from the internet at https://$HOST/"
echo "Every request needs the access key. Open the link below on your phone once:"
"$(dirname "$0")/print-url.sh" | grep trycloudflare || echo "(the server has not made its key yet; run scripts/print-url.sh in a moment)"
echo "Stop the tunnel with: scripts/stop-tunnel.sh"
