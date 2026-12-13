# Runs

| slug | branch | session_id | tmux | status | result | updated |
|---|---|---|---|---|---|---|
| first-task | feat/a | 111 | demo-first-task | done | First result | 2026-12-01 10:00 |
| no-session | main | - | - | done | Ran without tmux | 2026-12-01 11:00 |
| none-session | main | 222 | none | idle | Literal none | 2026-12-01 11:30 |
| reused | feat/b | 333 | demo-reused | done | Old run | 2026-12-02 09:00 |
| reused-again | feat/b | 444 | demo-reused | running, parked (read-only) | New run with a pipe \| inside | 2026-12-03 09:00
| short | x |

Some notes between tables.

| slug | branch | session_id | tmux | status | result | updated |
| second-table | dev | 555 | demo-second | running | Second table, no separator row | 2026-12-04 08:00 |
