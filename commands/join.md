---
description: Join an agent to a squad room (group) by id
allowed-tools: Bash(squad:*)
argument-hint: <agent-id> <room-id>
---
Arguments: $ARGUMENTS

Interpret them as `<agent-id>` (who joins) and `<room-id>` (the room/group to join).
If either is missing, ask me and stop. Otherwise run:

`squad register --as <agent-id> --group <room-id>`

Then report: **`<agent-id>` joined room `<room-id>`**. The room's master can now order it
(`squad send --group <room-id> --text "..."`); the daemon auto-spawns `<agent-id>` to handle orders,
or `<agent-id>` can run the squad-chat **live loop** (connect over MCP, loop `next_message`) to
receive them in its own session. (Add `--live` to register if you'll *only* run it as a live MCP
member and don't want the headless auto-spawn.)
