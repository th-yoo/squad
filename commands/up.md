---
description: Squad — bring up an agent (lean claude in a tmux window, or headless)
allowed-tools: Bash(squad:*)
argument-hint: <id> <room> [--master] [--repo <dir>] [--headless] [--fresh]
---
Arguments: $ARGUMENTS

Interpret as `<id> <room>` plus optional flags. If id or room is missing, ask me and stop. Otherwise
run `squad up $ARGUMENTS` — launches a **lean** `claude` (no plugins/hooks) as `<id>`, seated in
`<room>`, looping `next_message`:

- default = **watchable tmux window** (resumable across `down`/`up`),
- `--master` = owns the room and dispatches orders,
- `--headless` = a one-shot background worker,
- `--repo <dir>` = working dir (default `$PWD`), `--fresh` = new session (don't resume).

Report: **`<id>` up in `<room>`** — watch with `tmux attach -t squad`.
