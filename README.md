# tmux fleet viewer

**Watch your Claude Code fleet in tmux without touching it.**

When you run many Claude Code sessions in tmux, you have to check each one by hand to find the one that waits for you. The tmux fleet viewer is a small local web page that shows every tmux session at once, with a live screen and a status for each. It is strictly read-only: it never types into a pane, never closes a session and never changes tmux.

![The Live tab: every tmux session with its screen and status](docs/images/live.png)

## Features

- **Live grid.** One tile per tmux session, with the last lines of its screen in color and a status badge: **needs you** (a permission dialog, a trust prompt, a y/n question), **working**, **idle** or **unknown**. Sessions that need you go to the top. The "Needs you" filter lists only those, longest wait first. Click a tile for a longer, scrollable screen.
- **Finished.** Sessions that are still open but whose work is done (marked done in a `runs.md` table, or their branch is merged). The tab is a view only. You close sessions yourself, in tmux.
- **Usage.** Claude Code usage per project and per session from the local transcripts: the current 5 hour window, today, the week and the last 14 days, as estimated API cost and tokens.
- **Ports.** Every listening TCP port on the Mac, grouped by project, mapped to the tmux pane and process that holds it.
- **Always at hand.** An installable web app (PWA) and a macOS menu bar app that shows the count of working sessions and of sessions that need you.

![The Usage tab](docs/images/usage.png)

![The Ports tab](docs/images/ports.png)

## Requirements

- macOS (Apple silicon or Intel). The Ports tab and the menu bar app are macOS only.
- [tmux](https://github.com/tmux/tmux) 3.x (tested with 3.6)
- [Bun](https://bun.sh) 1.3 or later (tested with 1.3.14)
- [Claude Code](https://docs.claude.com/en/docs/claude-code) for the Claude status and the Usage tab. The grid works for any tmux session without it.
- For the menu bar app: the Xcode command line tools (`xcode-select --install`), for `swiftc` and `iconutil`.

## Install and run

```sh
git clone https://github.com/johnmicahmiguel/tmux-fleet-viewer.git
cd tmux-fleet-viewer
bun install            # xterm.js for the detail view (optional)
bun run setup          # checks your Mac, asks a few questions, can start the viewer at login
```

Setup is optional: `bun start` with no setup shows every tmux session on the default tmux server in one grid at `http://127.0.0.1:4747/`. Setup adds groups, a project list and start at login.

### What setup does

1. It says what the viewer does, and that it is read-only.
2. It checks for tmux, Bun 1.3 or later, and Claude Code (optional). When one is missing, it prints the command that installs it.
3. It asks three plain questions. Each one has a suggested answer, so you can press Enter:
   - **Groups folder.** It finds a folder that already has `runs.md` files (for example `~/.claude-conductor`) and suggests it. Or answer `none` for one grid.
   - **Projects list.** Start empty, or import a JSON list of projects.
   - **Start at login.** A LaunchAgent that keeps the viewer running (macOS).
4. It shows a review screen. Nothing is written until you confirm it.
5. It writes `~/.config/tmux-fleet-viewer/env` and `projects.json`, installs the LaunchAgent if you said yes, opens the page, and prints what to do next.

```text
Review
  Groups folder     ~/.claude-conductor
  Projects list     empty list
  Start at login    yes (install the LaunchAgent)
  Address           http://127.0.0.1:4747/ (this Mac only)
  Files:
    ~/.config/tmux-fleet-viewer/projects.json  create
    ~/.config/tmux-fleet-viewer/env  create
Write these settings? [Y/n]
```

Run `bun run setup` again at any time. It shows the current settings and lets you change one. It never overwrites a file without a dated backup next to it, and a rerun with the same answers changes nothing.

For scripts, every question has a flag (`bun run setup --help`):

```sh
bun run setup --yes                                   # all defaults, no LaunchAgent
bun run setup --yes --groups ~/work --import-registry ~/projects.json --install
```

When no session runs yet, the page shows how to start one and points to setup:

![The first-run page with no sessions](docs/images/first-run.png)

### Keep it running (LaunchAgent)

Setup installs it for you. The scripts also work on their own:

```sh
scripts/install-launchagent.sh     # copies the app to ~/.local/share/tmux-fleet-viewer and starts it at login
scripts/print-url.sh               # prints the URL
scripts/uninstall-launchagent.sh   # stop and remove
```

Run the installer again after an update. It makes a clean copy of the app (files that an update removed do not stay), keeps the state folder, and prints the active settings. Logs go to `~/.local/state/tmux-fleet-viewer/server.log`. The agent reads `~/.config/tmux-fleet-viewer/env` at start. `FLEET_*` settings in your shell when you run the installer are copied into the agent and win over the file.

### Install the page, or use the menu bar app

- In Chrome, open the page and click the install icon in the address bar. In Safari, use File, then Add to Dock.
- The menu bar app: `scripts/build-menubar.sh` builds it, installs it to `~/Applications` and starts it. `scripts/uninstall-menubar.sh` removes it.

Details: [docs/menubar.md](docs/menubar.md).

## How grouping works

Grouping is optional. With no setup, the Live tab shows one grid of all sessions.

To group sessions, make a groups folder (default `~/.config/tmux-fleet-viewer/groups`) with one subfolder per group. The name of the subfolder is the group name. A session joins a group by these rules, in this order:

1. **runs.md.** If a group folder holds a `runs.md` file with a markdown table that has `tmux` and `status` columns, a session whose name is in the `tmux` column joins that group. The row also gives the branch, status and result that the tile and the Finished tab show.
2. **Session prefix.** Else the longest group name that is a prefix of the session name, followed by `-`, wins. For example, the session `acme-api-fix-login` joins `acme-api`, not `acme`.
3. **Other.** Every other session goes to the "Other" group.

A `runs.md` table looks like this (other columns are fine, and the order does not matter):

```markdown
| slug | branch | tmux | status | result | updated |
|---|---|---|---|---|---|
| fix-login | feat/fix-login | acme-api-fix-login | running | | 2026-01-05 10:00 |
| add-cart | feat/cart | demo-web-cart | done | PR #12 merged | 2026-01-04 16:20 |
```

A session is **finished** when its row status starts with `done`, `merged` or `cleaned`, or when its branch is merged into the target branch of the project repo. The git check needs a project list.

The optional **project list** (default `~/.config/tmux-fleet-viewer/projects.json`) gives each group a project name and a repo path:

```json
[
  { "slug": "acme-api", "name": "Acme API", "path": "/Users/you/code/acme-api" },
  { "slug": "demo-web", "name": "Demo web app", "path": "/Users/you/code/demo-web" }
]
```

The `slug` is the group name. The Usage and Ports tabs also use the paths to put folders and ports under the right project.

## Configuration

All settings are optional. Put them in `~/.config/tmux-fleet-viewer/env` (one `KEY=VALUE` per line, `#` for comments; `bun run setup` writes this file), or set them in the environment, which wins over the file. Only `PORT` and `FLEET_*` keys count. `bun src/server.ts --print-config` shows the active settings and where each one comes from.

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `4747` | The port on 127.0.0.1 |
| `FLEET_CONFIG_DIR` | `~/.config/tmux-fleet-viewer` | The folder for the env file, the groups folder and the project list (environment only) |
| `FLEET_GROUPS_DIR` | `<config>/groups` | The groups folder (`FLEET_CONDUCTOR_DIR` also works) |
| `FLEET_REGISTRY` | `<config>/projects.json` | The project list |
| `FLEET_STATE_DIR` | `~/.local/state/tmux-fleet-viewer` | Hook status files, allowed hosts and the remote access key |
| `FLEET_TMUX_BIN` | first of `/opt/homebrew/bin/tmux`, `/usr/local/bin/tmux`, `/usr/bin/tmux` | The tmux binary |
| `FLEET_TMUX_SOCKET` | none | A tmux socket name (`tmux -L`), to watch another tmux server |
| `FLEET_TICK_MS` | `2000` | Time between two updates while a page is open |
| `FLEET_AGENTS` | on | `0` turns off the `claude agents --json` status layer |
| `FLEET_CLAUDE_BIN` | `~/.local/bin/claude`, then Homebrew | The Claude Code binary for that layer |
| `FLEET_USAGE` | on | `0` turns off the Usage tab |
| `FLEET_CLAUDE_PROJECTS` | `~/.claude/projects` | Where the Claude Code transcripts are |
| `FLEET_USAGE_WEEK_RESET` | none | Your weekly limit reset in local time, for example `thu 09:00`. Without it, the week is the last 7 days |
| `FLEET_USAGE_REFRESH_MS` | `45000` | Shortest time between two transcript scans |
| `FLEET_PORTS` | on | `0` turns off the Ports tab |
| `FLEET_PORTS_CACHE_MS` | `5000` | How long one ports scan is reused, at least 2000 |
| `FLEET_REMOTE` | off | `1` (or `--remote`) turns on remote access, see below |
| `FLEET_VIEWER_ALLOWED_HOSTS` | none | Extra hostnames for remote access (the file `allowed-hosts` in the state folder adds more) |

The status hook makes the Claude status faster and exact. It is opt-in, because it changes `~/.claude/settings.json`: see [docs/hook.md](docs/hook.md).

## Security model

- **Read-only.** The viewer runs only three tmux commands: `list-panes`, `capture-pane -p` and `display-message -p`. Every tmux command goes through one allowlist that refuses all other verbs. It never attaches a client and never uses control mode, because a control-mode client can run commands even in read-only mode. Other commands are fixed read-only forms: `git rev-parse`, `git merge-base --is-ancestor` and `git symbolic-ref` for the Finished tab, `ps`, `netstat` and `lsof` for the Ports tab, and `claude agents --json`. A source-scan test fails the build if a tmux write verb, a git write command, a process signal or a write route shows up in the code.
- **GET only.** The server answers GET and HEAD only. There is no route that changes anything.
- **Loopback by default.** The server binds to 127.0.0.1, accepts only loopback Host headers (against DNS rebinding), refuses cross-site requests and frames, and sends a strict Content Security Policy. Pane text is escaped on the server and kept only in memory.
- **Remote access is off by default.** See below.
- **No credentials, no network calls.** The viewer reads no credentials and calls no outside service. A source-scan test checks that.

Pane screens can show secrets (tokens, `.env` files). Anyone who can open the page can read them. Read [SECURITY.md](SECURITY.md) for the threat model and how to report a problem.

## Remote access through a Cloudflare tunnel (opt-in)

You can open the viewer on your phone through a Cloudflare quick tunnel. This puts your pane screens on the internet, so it needs two explicit steps and an access key.

```sh
brew install cloudflared
scripts/install-launchagent.sh --remote   # or: bun src/server.ts --remote
scripts/start-tunnel.sh                   # starts cloudflared and prints the link with the key
scripts/stop-tunnel.sh                    # stops the tunnel
```

With remote access on, the server makes a random access key on its first start and keeps it in `~/.local/state/tmux-fleet-viewer/remote-key` (mode 0600). Every request that does not come straight from loopback needs the key, including the live stream. A browser gets it once from the link `https://<host>/?key=<key>`: the server checks the key, puts it in an HttpOnly, Secure, SameSite=Strict cookie and removes it from the address bar. Scripts can send `Authorization: Bearer <key>`. Requests that come through a proxy (with headers like `CF-Connecting-IP` or `X-Forwarded-For`) need the key even when the Host header says loopback. Loopback use needs no key.

Treat the link like a password. To change the key, delete the `remote-key` file and restart the viewer. That signs out every remote browser. To turn remote access off, run `scripts/install-launchagent.sh` again without `--remote`.

The tunnel hostname changes each time cloudflared starts. Over the tunnel the page fetches the fleet every 2 seconds instead of the live stream, because Cloudflare holds the stream back.

## Test

```sh
bun test
```

The tests that use real tmux run on their own tmux server (a separate socket), with sessions named `fleet-viewer-test-*`. They never see or touch your sessions.

## More

- [docs/design.md](docs/design.md): how it works and why
- [docs/usage.md](docs/usage.md): the Usage tab, its data and its accuracy
- [docs/ports.md](docs/ports.md): the Ports tab
- [docs/hook.md](docs/hook.md): the optional status hook
- [docs/menubar.md](docs/menubar.md): the installable app and the menu bar app
- [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md)

## License

MIT. See [LICENSE](LICENSE).
