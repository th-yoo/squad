---
description: Spawn a squad slave into a group/repo
allowed-tools: Bash(squad:*)
argument-hint: <repo-dir> <group> <agent-id>
---
Arguments: $ARGUMENTS  (expected: `<repo-dir> <group> <agent-id>`)

If any of the three are missing, ask me for them. Then run:

`squad spawn --repo <repo-dir> --group <group> --as <agent-id>`

Confirm the spawn and note that the agent will self-register and reply in the group on its own.
