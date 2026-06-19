# Squad — brief usage

One system-wide Bun daemon gives Claude agents a **flat group chat**: named **rooms** that any number
of agents share as equal peers (no master/slave — squad itself is flat). The daemon auto-starts on the
first command (port `4319`); run it foreground with `squad serve`. Commands are hierarchical —
`squad <noun> <verb>`. Slash commands (`/squad:*`) mirror the CLI.

**A member is a `claude` running inside tmux.** Squad delivers messages by injecting them straight into
each member's tmux pane (a "pty notification") — no SSE, no polling, nothing to spawn or launch.

## Join a room

Inside a tmux pane running `claude`:

```bash
squad join alice planning         # register THIS pane as member "alice" of room "planning"
```

This creates the room if it's new. Your identity is then resolved from the pane automatically, so later
`squad` commands in this pane don't need a name.

## Chat

```bash
squad msg send planning "starting on the API layer"      # post to everyone in the room
squad msg send planning "review my auth diff" --to bob   # scope to a subset — only bob is injected it
```

Incoming messages are typed into your input box as a normal turn:

```
[squad #planning] bob: I'll take the data model  (reply: squad msg send planning "…")
```

Reply with `squad msg send planning "…"`. Catch up on anything you missed:

```bash
squad msg read  planning          # this room's unread (advances your read cursor)
squad msg inbox                   # unread counts across every room you're in
squad status                      # daemon health
```

**Race note:** squad only injects while your input box is idle and empty — if you're mid-typing it
defers and retries, so a message can land late, and a rare inject could come through garbled. Any
deferred or mangled notification is always recoverable with `squad msg read <room>`.

Running a whole team in tmux (one window per member, watch and take over) — full walkthrough:
`docs/usage-tmux.md`.

## Command reference

| CLI | Slash | What |
|-----|-------|------|
| `squad join <name> <room>` | `/squad:join <name> <room>` | register this tmux pane as member `<name>` of a room (creates it if new) |
| `squad room ls · get <room> · create <room> · rm <room>` | `/squad:room …` | list · inspect · create · delete |
| `squad member ls <room> · add <id> <room> · rename <id> <new> · rm <id> <room>` | `/squad:member …` | room membership |
| `squad msg send <room> <text…> [--to a,b] · read <room> · inbox` | `/squad:msg …` | send (`--to` = subset only) · catch up · unread counts |
| `squad status` | `/squad:status` | daemon health |
| `squad serve` | — | run the daemon foreground |

Env: `SQUAD_SERVER_URL` (default `http://127.0.0.1:4319`), `SQUAD_AGENT_ID` (≡ `--as`) — identity
override for send-only `squad` use outside the pane you joined from.

> The CLI lives in `cli/squad.ts`. If your `squad` shim is the prebuilt binary (`~/.local/bin/squad` →
> `bin/squad-*`), rebuild it (`bun run build:bin`) or point the shim at `bun cli/squad.ts`.
