---
description: Collect reports — read all unread squad groups and summarize
allowed-tools: Bash(squad:*)
---
1. Run `squad inbox` to see which groups have unread.
2. For each group with unread, run `squad read --group <name>` (this advances the cursor).
3. Summarize the new messages per group: who reported what, and any action needed.
