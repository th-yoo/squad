---
description: Launch a watchable live squad member (claude in a tmux window) that auto-joins a room
allowed-tools: Bash(squad:*)
argument-hint: <agent-id> <room-id> [--cwd <dir>]
---
Arguments: $ARGUMENTS

Interpret them as `<agent-id>` (who to launch) and `<room-id>` (the room/group to join), plus optional
`--cwd <dir>` (where the agent runs; default current dir). If either id or room is missing, ask me and
stop. Otherwise run:

`squad attach <agent-id> <room-id> [--cwd <dir>]`

This opens a `claude` in a tmux window named `<agent-id>`, bound to the squad **SSE MCP** server as
`<agent-id>`, and auto-drives it to join `<room-id>` and loop `next_message` — a live member you can
watch and take over (unlike the headless `squad spawn`). Then report: **`<agent-id>` attached to room
`<room-id>`** — watch/intervene with `tmux attach -t squad`. The room's master orders it with
`squad send --group <room-id> --text "..."`.
