---
description: Collect reports — read all unread squad rooms and summarize
allowed-tools: Bash(squad:*)
---
1. Run `squad msg inbox` to see which rooms have unread.
2. For each room with unread, run `squad msg read <name>` (this advances the cursor).
3. Summarize the new messages per room: who reported what, and any action needed.
