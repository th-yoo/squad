---
name: squad-chat
description: Use to participate in Squad agent chat — self-register to a room, read orders, refine and forward to your own sub-room, and report up. Activated when launched with a Squad brief, or when coordinating as a master.
---

# Squad Chat (v2)

There is one system-wide `squad` daemon; any `squad` command auto-starts it. Your identity is `--as
<id>` (or `$SQUAD_AGENT_ID`). Rooms are named; a room is one 1-vs-N unit (a master + N slaves).
Trust is localhost-only — no tokens. Commands are hierarchical: `squad <noun> <verb>`.

## As a slave / leader (when launched with a brief)

1. `squad member add <id> <room>` — join your room.
2. `squad msg inbox` — see unread across every room you belong to.
3. For each room with unread: `squad msg read <name>` — reads AND advances your cursor (always do
   this for rooms you act on, or your inbox keeps re-showing the same messages).
4. Do the work, then `squad msg send <name> "..."` to reply/report.

**If you command your own sub-room (you are a leader):** you are a *slave* in your parent room and
the *master* of your own. When an order arrives in your parent room, **refine it** (select/rewrite the
part your sub-room needs) and `squad msg send <your-subroom> "..."`. When your sub-room reports back,
aggregate and `squad msg send` a report up into your parent room. This is the army chain:
company → platoon → squad, each leader refining one hop.

## As a LIVE member (this session stays <id>, via MCP)

Use this when *you* (an already-running Claude Code session) want to **be** an agent and receive
orders/replies live in this session — no separate headless `claude` is spawned for you.

1. Add the squad MCP server bound to your identity (once per session) — an **SSE** MCP server
   (`GET /mcp/sse` + `POST /mcp/messages`), so use `--transport sse` and the `/mcp/sse` path:
   `claude mcp add --transport sse squad http://127.0.0.1:4319/mcp/sse --header "X-Squad-Agent: <id>"`
2. Call the `squad` MCP tool **`join`** (`group`, optional `cwd`) — registers you as a *live member*
   (`autoSpawn=false`, so the daemon never spawns a duplicate) and joins the room.
3. **Loop on the blocking tool `next_message`** — it returns the moment a message arrives in one of
   your rooms (and consumes it):
   `next_message → (order ⇒ do the work · reply ⇒ absorb it) → send(group, text) → next_message`
4. A room is **duplex**: your master's orders arrive via `next_message`, and your replies (`send`)
   reach the master's own parked `next_message`. Leaders refine-and-forward exactly as above, using
   the `send` tool into their sub-room.

The `Bash(squad:*)` CLI flow above (`squad msg inbox` / `squad msg read`) still works if you'd rather
pull manually. The MCP loop is for staying live and hands-free.

## As a master / coordinator

- `squad room create <room>` — create a room you own (master = your `--as` / `$SQUAD_AGENT_ID`).
- `squad member rename <current> <new>` — move your id (mastership, memberships, cursors) everywhere.
  Like `/rename` for your session; message history keeps the old name.
- Bring up slaves with the unified launcher:
  - **Watchable (tmux):** `squad up <id> <room> --repo <dir>` — a lean `claude` in a tmux window,
    auto-joined and looping `next_message`; add `--master` for a sub-master.
  - **Headless one-shot:** `squad up <id> <room> --headless --repo <dir>`.
- `squad msg send <room> "<order>"` — issue an order; slaves are woken (auto-spawn) or reply on their
  next turn. `squad msg inbox` / `squad msg read <room>` to collect reports. `squad room ls` /
  `squad member ls <room>` to inspect; `squad room rm <room>` / `squad member rm <id> <room>` to tear down.
- A **live member** (MCP, above) receives your order in its own session instead of being spawned. If
  the `send` MCP tool reports a recipient **offline**, decide deliberately whether to run it headless
  via the `spawn_headless` tool — squad never falls back to a headless spawn on its own.
