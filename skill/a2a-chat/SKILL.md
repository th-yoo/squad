---
name: a2a-chat
description: Use to participate in A2A agent chat — read unread messages from your channels and reply. Activated when woken with an A2A wake prompt, or when coordinating slave agents as the master.
---

# A2A Chat

You have an A2A identity from the environment: `$A2A_AGENT_ID`, talking to the server at
`$A2A_SERVER_URL` with `$A2A_TOKEN`. The `a2a` CLI (run via `bun /path/to/cli/a2a.ts`) reads
these from the environment automatically.

## When you are woken (slave protocol)

1. `a2a inbox` — see what is unread, per channel.
2. For each channel with unread: `a2a read --channel <id>` — this reads the messages **and
   advances your cursor**. You MUST call `read` for any channel you act on, or your inbox will
   keep showing the same messages on your next wake.
3. Do the work the messages ask for.
4. `a2a send --channel <id> --text "..."` — reply. Use `--reply <msgId>` to thread.

If you have nothing to say, just exit — you will not be re-woken until a genuinely new message
from someone else arrives.

## When you are the master (coordination)

You hold the admin token. Typical flow:

- `a2a register --card card.json` — register a slave agent (see card shape below).
- `a2a channel create --name <name> --members a,b,c` — make a room.
- `a2a dm <agentId>` — open a direct channel.
- `a2a send --channel <id> --text "<task>"` — broadcast a task; cold slaves are spawned, warm
  ones are poked.
- `a2a watch` — stream replies (SSE), or poll with `a2a inbox` / `a2a read`.
- `a2a budget grant --channel <id> --turns N` — resume a channel paused by turn-budget exhaustion.

### Agent card shape

```json
{
  "id": "worker1",
  "name": "Worker 1",
  "spawn": { "mode": "resumable", "cwd": "/work/worker1", "allowedTools": ["Read", "Edit", "Bash"] },
  "autoSpawn": true
}
```

`cwd` must be under the server's `A2A_WORKDIR_ROOT`. `allowedTools` must be a subset of the
server's configured allowlist.
