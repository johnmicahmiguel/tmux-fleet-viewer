# Status hook (opt-in)

The viewer works without this hook: it then uses the screen check and `claude agents --json`. The hook makes the status faster and exact for Claude sessions, including "waiting" for permission dialogs.

## What it does

`hooks/fleet-status-hook.sh` runs on Claude Code events. It reads the event JSON from stdin, and if the session runs inside tmux (`$TMUX_PANE` is set), it writes one small file:

```
~/.local/state/tmux-fleet-viewer/status/pane-<N>.json
{"v":1,"pane":"%12","server_pid":4242,"event":"Stop","status":"idle","session_id":"...","at":1796700000}
```

| Event | Status |
|---|---|
| SessionStart, Stop, Notification (idle_prompt) | idle |
| UserPromptSubmit, PreToolUse, PostToolUse, SubagentStop | working |
| PermissionRequest, Notification (permission_prompt, elicitation_dialog) | waiting |
| SessionEnd | file removed |

It writes through a temp file and a rename, sends all output to /dev/null, and always exits 0. It takes about 20 ms. Each entry is marked `"async": true`, so Claude does not wait for it.

The viewer uses a status file only when its pane is alive, runs Claude, belongs to the same tmux server, and the file is less than 12 hours old. Else it falls back to the screen check.

## Install (opt-in)

```sh
bun scripts/install-hook.ts --confirm
```

This changes a file outside the repo, so it runs only with `--confirm`. It adds one entry per event to `~/.claude/settings.json`, next to any hooks that are already there. It never replaces existing hooks and it writes a backup (`settings.json.fleet-viewer-backup-<time>`) first. New Claude sessions pick it up; running sessions pick it up on their next settings reload.

The entry that it adds for each event looks like this:

```json
{ "hooks": [ { "type": "command", "command": "/ABSOLUTE/PATH/hooks/fleet-status-hook.sh", "async": true, "timeout": 5 } ] }
```

The hook path points into the repo. If the repo is in `~/Documents`, that is fine: Claude runs the hook, not the LaunchAgent.

## Remove

```sh
bun scripts/install-hook.ts --confirm --remove
```
