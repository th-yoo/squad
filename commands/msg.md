---
description: Squad messages — send / read / inbox
allowed-tools: Bash(squad:*)
argument-hint: <send <room> <text...> | read <room> | inbox>
---
Arguments: $ARGUMENTS

Run `squad msg $ARGUMENTS` (as your `$SQUAD_AGENT_ID` / `--as`). Verbs:
- `send <room> <text...>` — issue an order / reply into a room.
- `read <room>` — read unread for a room (advances your cursor).
- `inbox` — unread counts per room.

If the verb or its required args are missing, ask me and stop.
