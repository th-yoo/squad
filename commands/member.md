---
description: Squad members — add / ls / rename / rm
allowed-tools: Bash(squad:*)
argument-hint: <add <id> <room> [--master] [--live] | ls <room> | rename <id> <new> | rm <id> <room>>
---
Arguments: $ARGUMENTS

Run `squad member $ARGUMENTS`. Verbs:
- `add <id> <room> [--master] [--live]` — add a member (`--master` owns the room; `--live` = SSE-only, no auto-spawn).
- `ls <room>` — list a room's members.
- `rename <id> <new>` — rename a member everywhere (mastership/memberships/cursors).
- `rm <id> <room>` — remove a member (demotes the room to masterless if it was the master).

If the verb or its required args are missing, ask me and stop. Then report the result.
