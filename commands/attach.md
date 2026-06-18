---
description: Launch a watchable live squad member (claude in a tmux window) that auto-joins a room
allowed-tools: Bash(squad:*)
argument-hint: <agent-id> <room-id> [--master] [--cwd <dir>]
---
Arguments: $ARGUMENTS

Interpret them as `<agent-id>` (who to launch) and `<room-id>` (the room/group), plus optional
`--master` (launch it as the room's master instead of a slave) and `--cwd <dir>` (where the agent
runs; default current dir). If either id or room is missing, ask me and stop. Otherwise run:

`squad attach <agent-id> <room-id> [--master] [--cwd <dir>]`

This opens a `claude` in a tmux window named `<agent-id>`, bound to the squad **SSE MCP** server as
`<agent-id>` — a live member you can watch and take over (unlike the headless `squad spawn`):

- default (slave): auto-driven to **join** `<room-id>` and loop `next_message` (do order → reply → loop).
- `--master`: seats `<agent-id>` as the room's **master** first, then drives it to **dispatch orders**
  to its slaves and loop `next_message` to collect their replies (operator-driven from its window).

Then report: **`<agent-id>` attached to room `<room-id>`**`(master)` if `--master` — watch/intervene
with `tmux attach -t squad`. Order a slave room with `squad send --group <room-id> --text "..."`, or
type a goal directly into a master's window.
