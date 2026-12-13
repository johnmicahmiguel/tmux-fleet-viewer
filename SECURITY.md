# Security

## Report a problem

Please do not open a public issue for a security problem. Use GitHub's private vulnerability reporting instead: on the repository page, open the Security tab and click "Report a vulnerability". Give the steps to reproduce, the version (commit) and what an attacker can do.

You get an answer within 7 days. A fix and a credit in the release notes follow, if you want one.

## What the viewer promises

- It never changes tmux or any process. It runs only `list-panes`, `capture-pane -p` and `display-message -p` in tmux, through one allowlist. It never attaches a client and never uses control mode. Every other command it runs is a fixed read-only form (`git rev-parse`, `git merge-base --is-ancestor`, `git symbolic-ref`, `ps`, `netstat`, `lsof`, `claude agents --json`).
- The server answers GET and HEAD only. It has no route that writes.
- It binds to 127.0.0.1 only.
- With no settings, only programs on the same Mac can reach it, and only with a loopback Host header.
- It writes only to its own state folder (`~/.local/state/tmux-fleet-viewer`). The optional hook installer is the one script that changes a file outside it (`~/.claude/settings.json`), only with `--confirm`, and it writes a backup first.

A bug that breaks one of these promises is a security problem. Please report it.

## Threat model

**In scope**

- Other web sites in your browser. They must not read pane text or trigger anything. The server checks the Host header (DNS rebinding), the Origin header and the fetch metadata headers, refuses frames, sends a strict Content Security Policy and sends no CORS headers.
- Pane text. A pane can show any bytes. The server escapes it before it goes into the page, and the page never runs it as HTML or script.
- Remote access, when you turn it on. Every request that does not come straight from loopback needs the 256-bit access key (a cookie or a Bearer header), compared in constant time. Proxy headers mark a request as remote even with a loopback Host.
- Command arguments. Pane ids, pids and git refs are checked against strict patterns before a process starts.

**Out of scope**

- Other programs that run as your user on the Mac. They can read your tmux panes directly, so the viewer does not try to stop them.
- A person who has your remote link. The link is the key. Keep it private and change the key if it leaks (delete `remote-key` and restart).
- Secrets that show on a pane screen. The viewer shows what tmux shows. The Ports tab hides values that look like secrets in command lines, as a best effort only.
- The accuracy of the Usage numbers.

## Remote access

Remote access is off by default. It needs `--remote` (or `FLEET_REMOTE=1`) and a tunnel that you start yourself. While it is on, anyone with the key can see every pane screen, the Usage tab and the Ports tab. Turn it off when you do not need it.
