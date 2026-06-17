---
description: Rename your squad id everywhere (like /rename names a session)
allowed-tools: Bash(squad:*)
argument-hint: <new-id> [current-id]
---
Arguments: $ARGUMENTS

Interpret them as `<new-id>` (required) and optional `<current-id>` (the id you currently use —
default to `$SQUAD_AGENT_ID`, or `boss` if unknown).

If no `<new-id>` was given, ask me for one and stop. Otherwise run:

`squad rename --as <current-id> --to <new-id>`

Then report: id changed **`<current-id>` → `<new-id>`** — mastership, memberships, and cursors moved
to the new id; message history keeps the old name. (Fails if `<new-id>` is already taken.)
