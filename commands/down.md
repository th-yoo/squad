---
description: Squad — stop an agent (and optionally remove it)
allowed-tools: Bash(squad:*)
argument-hint: <id> [<room>] [--rm]
---
Arguments: $ARGUMENTS

If id is missing, ask me and stop. Otherwise run `squad down $ARGUMENTS` — stops `<id>`'s tmux
window. With `<room> --rm` it also removes `<id>`'s membership in `<room>` and purges its lean
config + saved session (so a later `up` starts fresh). Report what was stopped/removed.
