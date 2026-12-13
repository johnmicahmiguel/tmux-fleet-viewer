#!/bin/sh
# Opt-in: installs and starts the viewer as a per-user LaunchAgent.
# Usage: scripts/install-launchagent.sh            (label com.tmux-fleet-viewer, port 4747)
#        scripts/install-launchagent.sh --remote   (also turn on remote access, for a tunnel)
#        FLEET_LABEL=... PORT=... scripts/install-launchagent.sh
# Undo with scripts/uninstall-launchagent.sh (same FLEET_LABEL).
set -eu

REMOTE=0
for arg in "$@"; do
  case "$arg" in
    --remote) REMOTE=1 ;;
    *) echo "unknown option: $arg (only --remote)" >&2; exit 1 ;;
  esac
done

LABEL="${FLEET_LABEL:-com.tmux-fleet-viewer}"
# The port: the shell, else the env file that bun run setup writes, else 4747.
CONFIG_DIR="${FLEET_CONFIG_DIR:-$HOME/.config/tmux-fleet-viewer}"
if [ -z "${PORT:-}" ] && [ -f "$CONFIG_DIR/env" ]; then
  PORT="$(sed -n 's/^[[:space:]]*\(export[[:space:]]*\)\{0,1\}PORT=["'"'"']\{0,1\}\([0-9]*\).*/\2/p' "$CONFIG_DIR/env" | tail -n 1)"
fi
PORT="${PORT:-4747}"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
BUN="${FLEET_BUN:-$(command -v bun || echo "$HOME/.bun/bin/bun")}"
LOGDIR="${FLEET_STATE_DIR:-$HOME/.local/state/tmux-fleet-viewer}"
# macOS stops a LaunchAgent from reading ~/Documents until you allow it, and
# the server would hang on its first file read. So run a copy of the app from
# a folder that macOS does not protect. Run this script again after an update.
APPDIR="${FLEET_APP_DIR:-$HOME/.local/share/tmux-fleet-viewer/$LABEL}"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

case "$LABEL" in *[!A-Za-z0-9._-]*) echo "bad label: $LABEL" >&2; exit 1;; esac
case "$PORT" in *[!0-9]*|"") echo "bad port: $PORT" >&2; exit 1;; esac
[ -x "$BUN" ] || { echo "bun not found at $BUN (set FLEET_BUN)" >&2; exit 1; }

case "$APPDIR" in
  /*/*) ;;
  *) echo "app folder must be an absolute path two levels deep: $APPDIR" >&2; exit 1 ;;
esac
[ "$APPDIR" != "$HOME" ] && [ "$APPDIR" != "$REPO" ] || { echo "refusing app folder $APPDIR" >&2; exit 1; }

# Refuse to replace a running job that came from another plist file (for
# example a second checkout run with another HOME): launchctl jobs are per
# user, not per HOME. FLEET_REPLACE_JOB=1 allows it.
LOADED="$(launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | sed -n 's/^[[:space:]]*path = //p' | head -n 1)"
if [ -n "$LOADED" ] && [ "$LOADED" != "$PLIST" ] && [ "${FLEET_REPLACE_JOB:-}" != 1 ]; then
  echo "A job named $LABEL already runs from $LOADED, not $PLIST." >&2
  echo "Use another FLEET_LABEL, or set FLEET_REPLACE_JOB=1 to replace it." >&2
  exit 3
fi

mkdir -p "$LOGDIR" "$HOME/Library/LaunchAgents" "$(dirname "$APPDIR")"
chmod 700 "$LOGDIR"
# A clean copy each time, so files that an update removed do not linger.
# Build it next to the old one, then swap. The state folder is not touched.
NEW="$APPDIR.new.$$"
rm -rf "$NEW"
mkdir -p "$NEW"
for d in src public hooks; do
  [ -d "$REPO/$d" ] || continue
  mkdir -p "$NEW/$d"
  cp -R "$REPO/$d/." "$NEW/$d/"
done
cp "$REPO/package.json" "$NEW/package.json"
# xterm.js for the detail view (optional: without it the page uses the HTML view).
if [ -d "$REPO/node_modules/@xterm/xterm" ]; then
  mkdir -p "$NEW/node_modules/@xterm/xterm"
  cp -R "$REPO/node_modules/@xterm/xterm/." "$NEW/node_modules/@xterm/xterm/"
fi
sed -e "s|__LABEL__|$LABEL|g" -e "s|__BUN__|$BUN|g" -e "s|__REPO__|$APPDIR|g" \
    -e "s|__PORT__|$PORT|g" -e "s|__LOGDIR__|$LOGDIR|g" -e "s|__REMOTE__|$REMOTE|g" \
    "$REPO/scripts/launchagent.plist.template" > "$PLIST"
# The agent reads its settings from the env file in this folder.
plutil -replace "EnvironmentVariables.FLEET_CONFIG_DIR" -string "$CONFIG_DIR" "$PLIST"
# A LaunchAgent does not see your shell, so copy FLEET_* settings set there too.
# They win over the env file. bun run setup clears them so the file decides.
for name in FLEET_GROUPS_DIR FLEET_CONDUCTOR_DIR FLEET_REGISTRY FLEET_TMUX_BIN FLEET_CLAUDE_BIN \
    FLEET_AGENTS FLEET_TICK_MS FLEET_USAGE FLEET_CLAUDE_PROJECTS FLEET_USAGE_WEEK_RESET FLEET_USAGE_REFRESH_MS \
    FLEET_PORTS FLEET_PORTS_CACHE_MS FLEET_VIEWER_ALLOWED_HOSTS; do
  eval "val=\${$name-}"
  if [ -n "$val" ]; then
    plutil -replace "EnvironmentVariables.$name" -string "$val" "$PLIST"
    echo "Setting $name for the agent."
  fi
done
plutil -lint "$PLIST" >/dev/null

# Replace a running copy with the same label, if any.
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
# bootout returns before the old job is gone; bootstrap fails (error 5) until it is.
i=0
while launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 && [ "$i" -lt 50 ]; do
  sleep 0.2
  i=$((i + 1))
done
if [ -d "$APPDIR" ]; then rm -rf "$APPDIR.old.$$"; mv "$APPDIR" "$APPDIR.old.$$"; fi
mv "$NEW" "$APPDIR"
rm -rf "$APPDIR.old.$$"
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Installed $LABEL ($PLIST), running a copy from $APPDIR."
echo "Open the URL with: $REPO/scripts/print-url.sh (port $PORT)"
echo
echo "Active settings (environment, then $CONFIG_DIR/env, then defaults):"
# The agent gets this shell's FLEET_* copies above, so this shows what it uses.
PORT="$PORT" FLEET_STATE_DIR="$LOGDIR" FLEET_REMOTE="$REMOTE" "$BUN" "$APPDIR/src/server.ts" --print-config | sed 's/^/  /'
echo
if [ "$REMOTE" = 1 ]; then
  echo "WARNING: remote access is ON. Tunnel requests need the access key in $LOGDIR/remote-key."
  echo "Start a tunnel with scripts/start-tunnel.sh. Reinstall without --remote to turn it off."
else
  echo "Remote access is off (loopback only). Reinstall with --remote to use a tunnel."
fi
