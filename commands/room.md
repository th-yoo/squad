---
description: Squad rooms — ls / get / create / rm
allowed-tools: Bash(squad:*)
argument-hint: <ls | get <room> | create <room> | rm <room>>
---
Arguments: $ARGUMENTS

Run `squad room $ARGUMENTS`. Verbs:
- `ls` — list all rooms with their members.
- `get <room>` — one room: members and message count.
- `create <room>` — create a room (you're added as its first member; usually you just `squad join` instead).
- `rm <room>` — delete the room (cascades members and messages).

If the verb or its required args are missing, ask me and stop. Then report the result.
