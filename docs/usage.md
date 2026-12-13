# Claude usage panel

The "Usage" tab and the header chip show Claude Code usage on this Mac, from the local transcripts. The chip reads "5h $X · N% of peak" (an estimate). Plan limits are not in the local logs, so the viewer does not show them.

## What it shows

- **Current 5 hour window**: estimated API cost and tokens since the window started, when it resets, the pace (cost at this rate by the reset), and a meter against your biggest 5 hour window of the last 7 days.
- **Week**: the last 7 days (or, with `FLEET_USAGE_WEEK_RESET`, the time since your weekly reset), the change against the 7 days before, and the number of 5 hour windows.
- **Today** and **per day** for the last 14 days (local time).
- **Live tmux sessions running Claude**: cost in the current window, today and over 7 days for each Claude pane.
- **By group or folder**: the same numbers per group (matched by the working folder of each reply against the project path in `projects.json`, its `-wt/` worktree folders and its `extra_repos`). Without a project list, each folder is its own row. Temporary and scratch folders form one row. The list shows at most 15 rows; the rest form one "other folders" row.

Tiles show no token or cost numbers. The numbers stay on the Usage tab.

## Data source

The Claude Code transcripts in `~/.claude/projects/<folder>/<session>.jsonl` and `<session>/subagents/*.jsonl`. Each assistant line carries `message.usage` (input, output, cache read, cache write by 5 minute and 1 hour TTL, speed), the model, a timestamp and the working folder. One API reply is written as several lines with the same message id and request id, so lines are counted once per id pair (as ccusage does). Subagent transcripts count for the session that started them.

The panel never writes, moves or locks anything under `~/.claude`, and it reads no credentials or keychain items and calls no API. A source-scan test checks that `src/usage.ts` and `src/pricing.ts` hold no file write calls, and that no server file reads a credential or makes a network call.

## Cost and load

- The scan runs only when a page asks (`GET /api/usage`): every 30 s while the Usage tab is open, every 60 s otherwise for the chip, never while the page is hidden. The server scans at most once per 45 s and shares one scan between pages.
- The first scan reads the transcripts changed in the last 15 days once. Later scans read only the bytes added since the last scan (an offset per file). A half-written last line waits for the next scan, unless the file has not changed for 2 minutes.
- Measured on one Mac (346 transcripts, 1.08 GB in 15 days): first scan 1.1 to 1.2 s wall time, about 0.9 s CPU. A scan with no new data: 4 to 9 ms. A test server polled every 5 s for 100 s: 0.28 s CPU in total (about 0.3 percent of one core), including the tmux snapshot for the session join. Memory: about 35 MB of heap for 15 days of records; the process RSS rose to about 230 MB during the first scan and settled near 150 MB.

## Accuracy

- In a check over one week, daily tokens and cost matched `ccusage daily` exactly, and the active 5 hour window start and the 7-day peak window matched `ccusage blocks`.
- Cost is at API list prices (see `src/pricing.ts`): cache writes 1.25x input (5 minutes) or 2x input (1 hour), per-model cache read prices, fast mode 2x. A Max plan does not bill per token, so the dollar figure only shows relative size. Unknown models count as tokens only and are named on the page; a model in a known family with no exact price uses the newest price of the family and is named too.
- The 5 hour meter compares with your own peak, and the week is rolling unless `FLEET_USAGE_WEEK_RESET` is set.
- 5 hour windows are estimated like ccusage: a window starts at the hour of the first reply after a gap, and lasts 5 hours. Anthropic's own windows can start at a different minute.
- Usage from other computers, claude.ai, the phone app or the API is not in these files.

## Joining tmux sessions to Claude sessions

1. `claude agents --json` (the existing status layer, every 30 s) gives the session id of the Claude process in each pane: exact.
2. Else the newest transcript in the folder that Claude Code uses for the pane's current path (`pane_current_path`, now part of the one `list-panes` call). When two panes share a folder, both get the newest transcript and the page says "folder, shared".
3. Else "no transcript found".
