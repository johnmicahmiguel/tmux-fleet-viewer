#!/bin/sh
# Quits and removes the menu bar app, its launch at login entry and its settings.
# The viewer itself (LaunchAgent com.tmux-fleet-viewer) is not touched.
set -eu

NAME="Fleet Viewer Menu"
EXE="FleetViewerMenu"
BUNDLE_ID="com.tmux-fleet-viewer.menubar"
APP="${FLEET_MENUBAR_DEST:-$HOME/Applications}/$NAME.app"

if [ -x "$APP/Contents/MacOS/$EXE" ]; then
  "$APP/Contents/MacOS/$EXE" --login-item off >/dev/null || true
fi
osascript -e "tell application id \"$BUNDLE_ID\" to quit" >/dev/null 2>&1 || true
sleep 0.5
pkill -x "$EXE" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$BUNDLE_ID.plist"
rm -rf "$APP"
defaults delete "$BUNDLE_ID" >/dev/null 2>&1 || true
echo "Removed $APP and its login item."
