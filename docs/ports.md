# Ports panel

The "Ports" tab lists every TCP port that listens on this Mac, grouped by project, so you can see which dev server, tunnel or tool holds which port. Each group starts closed and remembers when you open it.

## What each row shows

- The port, as a `http://localhost:<port>` link that opens in a new tab. A process that listens on one network address only (not loopback and not all interfaces) shows `:<port>` with no link.
- The bind addresses (`127.0.0.1`, `::1`, `0.0.0.0`, `::`). The IPv4 and IPv6 sockets of one process on one port form one row. A row that other machines can reach (any address that is not loopback) gets a small "LAN" mark.
- The process name and pid, the uptime, the command line (trimmed to 240 characters, with values that look like secrets replaced by `***`) and the working folder.
- The tmux session and the group, when they can be found.

## How a port maps to a project

1. `netstat -anv -p tcp` lists the listening sockets with their pids. It reads one kernel table, so it stays fast when the LaunchAgent runs at background priority on a busy Mac, and it also sees root processes (their rows have a name and command from `ps` but no folder). If netstat fails or prints a format without a pid column, `lsof -nP -w -iTCP -sTCP:LISTEN -F pctn` is the fallback. That walks every process: under the LaunchAgent with a load near 19 it took 1 to 5 s and once hit the 4 s limit, while netstat took about 10 ms.
2. One `lsof -a -p <pids> -d cwd -F pcn` call gives the working folder and name of each pid, and one `ps -ww -o pid=,etime=,command= -p <pids>` call gives the uptime and command line.
3. Project: the nearest folder above the working folder that holds `.git` (a folder in a repo, a file in a worktree). A worktree shows as `<repo>-wt/<name>`. When there is no repo, a project path from `projects.json` (or its `-wt/` worktree folder) of the matched group stands in.
4. Session and group: `ps -A -o pid=,ppid=` gives the parent chain, which is walked up to a tmux pane pid from the one `list-panes` call. The session name then maps to a group with the same rule as the Live tab (runs.md row, else the longest group prefix). When the process has no tmux parent, its working folder is matched against the project paths, as the Usage tab does.
5. Rows with no project and no group (system services, apps, processes whose folder is `/`) go to the "Other" group, which starts folded.

## Rules and cost

- Read-only. The panel never signals, stops or connects to any process or port, and it sends nothing to tmux. It does not probe ports to see if they speak HTTP.
- `GET /api/ports` runs a scan only when a page asks: every 5 s while the Ports tab is open and the page is visible. Answers are cached for 5 s (`FLEET_PORTS_CACHE_MS`, at least 2000) and one scan is shared between pages. The `.git` checks are cached for 5 minutes. It is a plain GET, so it works the same with the live stream and with the polling fallback.
- Measured on one Mac. From a normal shell, with 14 listening ports: a scan takes 75 to 165 ms wall time, almost all of it waiting on the child processes, and the server used 0.18 s of CPU over a minute of polling. Under the LaunchAgent (background priority) with a load near 18 and 18 listening ports: 0.25 to 1.5 s wall time, every scan complete.
- If neither netstat nor lsof can run, or lsof times out (4 s), the page says so. A pid that exits during a scan keeps its row with the lsof name and no folder or command.
- `FLEET_PORTS=0` turns the panel off.
- With remote access on, anyone who has the access key can also see this tab: command lines (with secret-looking values hidden), folders and ports. Use `FLEET_PORTS=0` if that is a concern. On a phone, the `localhost` links point to the phone itself, so they do not open the Mac's ports.
