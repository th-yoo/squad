---
description: Squad messages — send / read / inbox
allowed-tools: Bash(squad:*)
argument-hint: <send <room> <text...> | read <room> | inbox>
---
Arguments: $ARGUMENTS

Run `squad msg $ARGUMENTS`. Verbs:
- `send <room> <text...>` — post a message to everyone in the room.
- `read <room>` — print unread for a room and advance your read cursor.
- `inbox` — unread counts per room.

Identity is the pane you joined from (`squad join`), or `--as <id>` / `$SQUAD_AGENT_ID` for send-only
use outside that pane. New messages also arrive on their own, injected into your input box as
`[squad #<room>] <sender>: <text>` — `read` is for catching up on backlog.

If the verb or its required args are missing, ask me and stop.
