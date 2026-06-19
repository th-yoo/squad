---
description: Squad members — ls / add / rename / rm
allowed-tools: Bash(squad:*)
argument-hint: <ls <room> | add <id> <room> | rename <id> <new> | rm <id> <room>>
---
Arguments: $ARGUMENTS

Run `squad member $ARGUMENTS`. Verbs:
- `ls <room>` — list a room's members.
- `add <id> <room>` — add member `<id>` to a room (you must already be a member of that room).
- `rename <id> <new>` — rename a member everywhere (history keeps the old name).
- `rm <id> <room>` — remove a member from a room.

If the verb or its required args are missing, ask me and stop. Then report the result.
