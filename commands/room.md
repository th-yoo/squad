---
description: Squad rooms — create / ls / get / set / rm
allowed-tools: Bash(squad:*)
argument-hint: <create|ls|get|set|rm> [args]
---
Arguments: $ARGUMENTS

Run `squad room $ARGUMENTS`. Verbs:
- `create <room>` — create a room you own (master = your id; set it via `$SQUAD_AGENT_ID` or `--as <id>`).
- `ls` — list rooms (master + members).
- `get <room>` — one room: master, members, message count.
- `set <room> <new-master-id>` — change the room's master.
- `rm <room>` — delete the room (cascades members/messages).

If the verb or its required args are missing, ask me and stop. Then report the result.
