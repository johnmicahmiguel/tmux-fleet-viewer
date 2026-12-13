#!/bin/sh
# Builds the menu bar app "Fleet Viewer Menu.app", signs it ad hoc, installs it
# to ~/Applications and starts it.
# Usage: scripts/build-menubar.sh              build, install, start
#        scripts/build-menubar.sh --no-install build only (build/menubar/)
# Needs: Xcode command line tools (swiftc, iconutil) and bun (for the icon).
# Undo with scripts/uninstall-menubar.sh.
set -eu

REPO="$(cd "$(dirname "$0")/.." && pwd)"
NAME="Fleet Viewer Menu"
EXE="FleetViewerMenu"
BUNDLE_ID="com.tmux-fleet-viewer.menubar"
OUT="$REPO/build/menubar"
APP="$OUT/$NAME.app"
DEST_DIR="${FLEET_MENUBAR_DEST:-$HOME/Applications}"
BUN="${FLEET_BUN:-$(command -v bun || echo "$HOME/.bun/bin/bun")}"
INSTALL=1
[ "${1:-}" = "--no-install" ] && INSTALL=0

command -v swiftc >/dev/null || { echo "swiftc not found: run xcode-select --install" >&2; exit 1; }
[ -x "$BUN" ] || { echo "bun not found at $BUN (set FLEET_BUN)" >&2; exit 1; }

rm -rf "$APP" "$OUT/icons"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

# App icon, drawn by src/icon.ts.
"$BUN" "$REPO/scripts/render-icons.ts" "$OUT/icons" >/dev/null
iconutil -c icns "$OUT/icons/AppIcon.iconset" -o "$APP/Contents/Resources/AppIcon.icns"

BUILD="$(git -C "$REPO" rev-list --count HEAD 2>/dev/null || echo 1)"
sed -e "s|__BUILD__|$BUILD|" "$REPO/menubar/Info.plist" > "$APP/Contents/Info.plist"
plutil -lint "$APP/Contents/Info.plist" >/dev/null

ARCH="$(uname -m)"
swiftc -O -swift-version 5 -target "$ARCH-apple-macos13.0" \
  -framework AppKit -framework WebKit -framework ServiceManagement \
  -o "$APP/Contents/MacOS/$EXE" "$REPO"/menubar/Sources/*.swift

codesign --force --sign - --identifier "$BUNDLE_ID" "$APP"
codesign --verify --strict "$APP"
echo "Built $APP"

[ "$INSTALL" = 1 ] || exit 0

# Stop a running copy, then replace it.
osascript -e "tell application id \"$BUNDLE_ID\" to quit" >/dev/null 2>&1 || true
i=0
while pgrep -x "$EXE" >/dev/null 2>&1 && [ "$i" -lt 25 ]; do sleep 0.2; i=$((i + 1)); done
pkill -x "$EXE" 2>/dev/null || true

mkdir -p "$DEST_DIR"
rm -rf "$DEST_DIR/$NAME.app"
ditto "$APP" "$DEST_DIR/$NAME.app"
open "$DEST_DIR/$NAME.app"
echo "Installed and started $DEST_DIR/$NAME.app"
sleep 2
echo "Launch at login: $("$DEST_DIR/$NAME.app/Contents/MacOS/$EXE" --login-item status)"
