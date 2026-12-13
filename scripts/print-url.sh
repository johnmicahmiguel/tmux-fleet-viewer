#!/bin/sh
# Prints the viewer URL, and the remote links (with the access key) if remote
# access is on. Treat a remote link like a password: anyone who has it can see
# every pane.
set -eu
PORT="${PORT:-4747}"
DIR="${FLEET_STATE_DIR:-$HOME/.local/state/tmux-fleet-viewer}"
echo "http://127.0.0.1:$PORT/"
KEY=""
[ -f "$DIR/remote-key" ] && KEY="$(tr -d '[:space:]' < "$DIR/remote-key")"
if [ -f "$DIR/allowed-hosts" ]; then
  grep -v '^[[:space:]]*\(#\|$\)' "$DIR/allowed-hosts" | while read -r h; do
    if [ -n "$KEY" ]; then echo "https://$h/?key=$KEY"; else echo "https://$h/ (remote access is off: start the server with --remote)"; fi
  done
fi
