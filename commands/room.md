---
description: Create a squad room with the id you give it (you become its master)
allowed-tools: Bash(squad:*)
argument-hint: <room-id> [your-id]
---
Arguments: $ARGUMENTS

Interpret them as `<room-id>` (required — the room handle you choose, like a session name set by /rename)
and an optional `<your-id>` (default: `boss`).

If no `<room-id>` was given, ask me for one and stop. Otherwise run, substituting the values:

`squad register --as <your-id> --group <room-id> --master`

Then report: **room id = `<room-id>`** (master `<your-id>`), and tell me slaves join it with
`squad register --as <id> --group <room-id>` (or the `join` MCP tool with group `<room-id>`).
