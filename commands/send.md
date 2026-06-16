---
description: Send an order/message into a squad group
allowed-tools: Bash(squad:*)
argument-hint: <group> <text...>
---
Arguments: $ARGUMENTS  (expected: `<group>` then the message text)

If the group or text is missing, ask. Then run:

`squad send --group <group> --text "<text>"`

Report the resulting message seq.
