#!/bin/sh
# Stops and removes the LaunchAgent that install-launchagent.sh created.
set -eu
LABEL="${FLEET_LABEL:-com.tmux-fleet-viewer}"
case "$LABEL" in *[!A-Za-z0-9._-]*) echo "bad label: $LABEL" >&2; exit 1;; esac
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$PLIST"
# The app copy stays in ~/.local/share/tmux-fleet-viewer/$LABEL. Delete that folder by hand if you want.
echo "Removed $LABEL."
