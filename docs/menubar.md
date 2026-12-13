# One click away: the installable app (PWA) and the menu bar app

There are two ways to keep the viewer one click away. Both show the same page from the always-on viewer at `http://127.0.0.1:4747/`. Both are view only, like the viewer itself.

## The installable app (PWA)

The page is a web app that you can install. The server gives:

- `/manifest.webmanifest` (name, start URL `/`, `standalone` display, dark theme color, icons)
- `/icons/icon-192.png`, `/icons/icon-512.png` (rounded, for "any"), `/icons/maskable-192.png`, `/icons/maskable-512.png` (full bleed), `/apple-touch-icon.png` (180 px), `/icons/favicon-32.png`, `/favicon.svg`

The logo is "Radar": a deep blue tile with radar rings, a bright sweep, and each agent as a blip (green, blue, and amber with a halo when it needs you). There are three versions of the art: "any" (the macOS icon shape with a soft shadow, for the PWA and the menu bar app icon), "maskable" (full bleed, art inside the safe zone, also used for `apple-touch-icon.png`) and "favicon" (edge to edge with bolder lines; below 48 px the inner ring and the top highlight are left out). All icon links carry `?v=2`; when the art changes, bump `ICON_VERSION` in `src/icon.ts`, the `?v=` in the manifest and the pages, and the service worker cache name, so installed copies fetch the new icons (a test checks that they match).
- `/sw.js`, a small service worker, and `/offline.html`

The icons are drawn in code (`src/icon.ts`): one list of shapes gives the SVG and the PNGs. No image files are in git. To look at them as files, run `bun scripts/render-icons.ts <folder>`.

The service worker does one thing. When a page load fails (the viewer is down, or the tunnel gives 502, 503, 504, 521, 522, 523 or 530), it shows the "The viewer is not running" page. It never handles `/api/` requests (the fleet, the live stream, usage, ports), never handles scripts or styles, and never stores a response at run time. Its only cache holds the offline page and two icons. The tests in `tests/pwa.test.ts` run the worker against a fake browser and check this.

### Install in Chrome

1. Open `http://127.0.0.1:4747/` (or `http://localhost:4747/`).
2. Click the install icon at the right end of the address bar, or open the menu (three dots), then Cast, save and share, then Install page as app. Click Install.
3. The app opens in its own window and appears in Launchpad and in `~/Applications/Chrome Apps`. Drag it to the Dock if you like.

`127.0.0.1` and `localhost` are different origins, so each one installs as a separate app. Pick one.

### Add to the Dock in Safari (macOS 14 or later)

1. Open `http://127.0.0.1:4747/` in Safari.
2. Click File, then Add to Dock (or the Share button, then Add to Dock). Click Add.

Safari uses `/apple-touch-icon.png` for the Dock icon.

### Through the Cloudflare tunnel

With remote access on, the same files work at `https://<random>.trycloudflare.com/` (see the remote access section in the README), for example to add the page to a phone's home screen. Open the key link from `scripts/print-url.sh` first, so the browser has the access cookie. The tunnel hostname changes each time cloudflared starts, so an app installed from one tunnel URL stops working when the tunnel restarts. When the Mac is down, the tunnel gives an error status and the app shows the offline page.

## The menu bar app

`Fleet Viewer Menu.app` puts a small radar icon in the menu bar. It has no Dock icon.

- Click the icon: a popover (480 x 720) opens with the viewer page. It closes when you click outside it. Two minutes after it closes, the app drops the page, so the viewer does not keep streaming to a closed popover. The next open loads it again.
- The number next to the icon is the count of sessions that are working. A second number in orange is the count of sessions that need you (waiting). When something needs you, the lower blip of the radar grows. The app reads `GET /api/fleet` every 20 seconds and each time the popover opens. When the viewer does not answer, the icon is dimmed and has no number.
- Right-click (or Control-click) the icon for the menu: the status line, Open in Browser, Reload, Popover Size (small 420 x 600, medium 480 x 720, large 640 x 880), Launch at Login, Quit.
- If the viewer does not answer, the popover shows "The viewer is not running" with the command to start it, Try Again and Open in Browser.
- Links that leave the viewer (for example the port links on the Ports tab) open in the default browser.
- Keyboard in the popover: Command-R reloads, Command-W closes, Command-C and Command-V work.

### Build, install, rebuild

Needs the Xcode command line tools (`swiftc`, `iconutil`) and bun. No Xcode project.

```sh
scripts/build-menubar.sh               # build, sign ad hoc, install to ~/Applications, start
scripts/build-menubar.sh --no-install  # build only, to build/menubar/
```

Run the same command to rebuild: it quits the running copy, replaces the app and starts it again. The build output (`build/`) and `.app` bundles are not in git. The source is in `menubar/Sources` (Swift, AppKit, WebKit) and `menubar/Info.plist`.

### Launch at login

On its first start the app turns on launch at login. After that, the Launch at Login item in the menu decides, and a rebuild keeps your choice. The app uses the system Login Items list (SMAppService), which works for this ad hoc signed app. macOS may show a "Login item added" notice, and the app shows in System Settings, General, Login Items. If the system ever refuses, the app writes a user LaunchAgent `~/Library/LaunchAgents/com.tmux-fleet-viewer.menubar.plist` instead. It never touches the viewer's own LaunchAgent `com.tmux-fleet-viewer`.

From a shell:

```sh
"$HOME/Applications/Fleet Viewer Menu.app/Contents/MacOS/FleetViewerMenu" --login-item status   # or on, off
```

### Settings

- Another address (for example another port): `defaults write com.tmux-fleet-viewer.menubar viewerURL http://127.0.0.1:4747/`, then quit and start the app again.
- Two local notifications for scripts or hotkey tools: `com.tmux-fleet-viewer.menubar.toggle` opens or closes the popover, and `com.tmux-fleet-viewer.menubar.snapshot` writes `status-item.png` and `popover.png` to `~/Library/Caches/com.tmux-fleet-viewer.menubar/` (a fixed folder; the notification carries no data). They only show things; they change nothing.

### Uninstall

```sh
scripts/uninstall-menubar.sh
```

It turns off launch at login, quits the app, removes it from `~/Applications`, removes the fallback LaunchAgent if there is one, and deletes the app's settings. The viewer keeps running.

### Notes

- The popover web view does not use the service worker (WebKit turns service workers off in app web views), so the app shows its own "not running" message instead.
- The app is signed ad hoc, not notarized. It is built on this Mac, so Gatekeeper does not block it. To copy it to another Mac, build it there.
