# Design notes

How the viewer works, and why it works that way.

## Data flow

1. **Collector.** While a page is open, the server runs one `tmux list-panes -a -F ...` call every 2 seconds. That gives every pane with its session, pane id, command, pid, size, folder and last activity time. A second tmux call captures only the panes that changed (or whose capture is older than 10 seconds), with all the `capture-pane -p -e` commands joined into one tmux process.
2. **Grouping.** Each session goes to a group by its `runs.md` row, else by the longest group name that is a prefix of its name, else to "Other" (see the README).
3. **Status.** Three layers, in order of trust:
   - the optional hook status files (see `docs/hook.md`), which are exact for Claude sessions;
   - a screen check over the last lines of the capture: the Claude Code working spinner, the idle input box, permission and trust dialogs, and y/n prompts;
   - `claude agents --json`, which says busy or idle per Claude process.
   When two layers disagree on working against idle, the answer is "unknown". A shell pane counts as idle only after 15 seconds with no output, because a script loop in a shell keeps `bash` as its command.
4. **Server.** It keeps the latest state in memory and pushes only the tiles that changed over one Server-Sent Events stream. When no page is open, it runs no tmux at all.
5. **Page.** Static colored HTML for each tile (the server converts the ANSI colors and escapes the text). The detail view uses one xterm.js instance when it is installed, else the same HTML.

## Why no tmux control mode

tmux control mode (`tmux -C attach`) would push output events instead of polling. But in a test on tmux 3.5a, a control-mode client attached with `-r` (read-only) still ran `send-keys` and `kill-session` that were sent over its channel, and `refresh-client -C` resized a window, which stayed resized after the client left. An attached client also changes session activity times, the client used for window sizing and the `session_attached` flag. Plain `list-panes` and `capture-pane -p` calls attach nothing and change nothing, so the viewer uses only those.

## Cost

| Test (tmux 3.5a, 30 sessions of 120x40) | Result |
|---|---|
| 30 separate `capture-pane` calls, per round | about 104 ms wall time, 86 ms client CPU |
| One tmux call with 30 captures joined by `;`, per round | about 4 ms wall time, 3 ms client CPU |
| Pane sizes after 20 rounds of capture | unchanged |

At a 2 second tick, the batched approach costs roughly 1.5 ms of CPU per second for 30 panes. The Usage and Ports tabs scan only while a page asks for them, and cache their answers (see `docs/usage.md` and `docs/ports.md`).

## Read-only enforcement

- `src/tmux.ts` holds the only tmux allowlist: `list-panes`, `capture-pane` (always with `-p`, so tmux makes no paste buffer) and `display-message` (always with `-p`). A `;` argument is refused, so a command cannot chain a second one. Every tmux process starts through `runTmux`, which checks each command first.
- `src/exec.ts` is the only file that starts processes. Each command there has one fixed read-only form.
- `tests/source-scan.test.ts` fails the build if a tmux write verb appears anywhere in the shipped code, if tmux starts by another path, if a git write subcommand appears, if a file other than `src/exec.ts` starts or signals a process, if the server answers a method other than GET or HEAD, or if the page sends a write request.

## Finished sessions

A session is finished when its `runs.md` status starts with `done`, `merged` or `cleaned`, or when its branch is merged into the target branch (the local `origin/HEAD`, else `main`). The git check runs `git merge-base --is-ancestor` in the project repo from the project list, in a queue with a cache. The Finished tab only shows these sessions. Closing them is up to you.
