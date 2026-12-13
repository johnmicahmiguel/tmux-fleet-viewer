# Contributing

Thank you for your help. Bug reports, fixes and small features are welcome.

## Before you start

- For a large change, open an issue first, so we can agree on the approach.
- The viewer is read-only by design. A change that lets the page or the server change tmux or a process (send keys, close or make sessions, kill processes) will not be merged. The source-scan test in `tests/source-scan.test.ts` enforces this.
- Keep it light. It runs all day next to many Claude Code processes. It runs no tmux while no page is open, and a new feature must keep that.

## Set up

```sh
bun install
bun test
bun start
```

The tests that use real tmux make their own tmux server on a separate socket, with sessions named `fleet-viewer-test-*`. If you test by hand, do the same, so you never touch your real sessions:

```sh
tmux -L fleet-viewer-test new-session -d -s fleet-viewer-test-demo
FLEET_TMUX_SOCKET=fleet-viewer-test PORT=4800 bun src/server.ts
```

## Rules for a change

- Add or update tests. `bun test` must pass.
- New external commands go in `src/exec.ts`, in one fixed read-only form, with a test.
- No new runtime dependencies unless there is a strong reason.
- Fixtures and screenshots use fake data only: no real names, paths, hosts or tokens.
- Write plain, short sentences in docs and comments. Do not use the em dash character.
- One change per pull request, with a short summary of what changed and why.
