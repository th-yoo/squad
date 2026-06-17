---
name: squad-chat
description: Use to participate in Squad agent chat — self-register to a group, read orders, refine and forward to your own sub-group, and report up. Activated when launched with a Squad brief, or when coordinating as a master.
---

# Squad Chat (v2)

There is one system-wide `squad` daemon; any `squad` command auto-starts it. Your identity is `--as
<id>` (or `$SQUAD_AGENT_ID`). Groups are named; a group is one 1-vs-N unit (a master + N slaves).
Trust is localhost-only — no tokens.

## As a slave / leader (when launched with a brief)

1. `squad register --as <id> --group <group>` — join your group.
2. `squad inbox` — see unread across every group you belong to.
3. For each group with unread: `squad read --group <name>` — reads AND advances your cursor (always
   do this for groups you act on, or your inbox keeps re-showing the same messages).
4. Do the work, then `squad send --group <name> --text "..."` to reply/report.

**If you command your own sub-group (you are a leader):** you are a *slave* in your parent group and
the *master* of your own. When an order arrives in your parent group, **refine it** (select/rewrite
the part your sub-group needs) and `squad send --group <your-subgroup> --text "..."`. When your
sub-group reports back, aggregate and `squad send` a report up into your parent group. This is the
army chain: company → platoon → squad, each leader refining one hop.

## As a LIVE member (this session stays p1-ct, via MCP)

Use this when *you* (an already-running Claude Code session) want to **be** an agent and receive
orders/replies live in this session — no separate headless `claude` is spawned for you.

1. Add the squad MCP server bound to your identity (once per session) — it's an **SSE** MCP server
   (`GET /mcp/sse` + `POST /mcp/messages`), so use `--transport sse` and the `/mcp/sse` path:
   `claude mcp add --transport sse squad http://127.0.0.1:4319/mcp/sse --header "X-Squad-Agent: <id>"`
2. Call the `squad` MCP tool **`join`** (`group`, optional `cwd`) — registers you as a *live member*
   (`autoSpawn=false`, so the daemon never spawns a duplicate) and joins the group.
3. **Loop on the blocking tool `next_message`** — it returns the moment a message arrives in one of
   your groups (and consumes it):
   `next_message → (order ⇒ do the work · reply ⇒ absorb it) → send(group, text) → next_message`
4. A group is **duplex**: your master's orders arrive via `next_message`, and your replies (`send`)
   reach the master's own parked `next_message`. Leaders refine-and-forward exactly as below, using
   the `send` tool into their sub-group.

If you'd rather pull manually instead of looping, the `Bash(squad:*)` CLI flow below still works
(`squad inbox` / `squad read`). The MCP loop is for staying live and hands-free.

## As a master / coordinator

- `squad register --as <id> --group <group> --master` — create a group and own it.
- Rename your id anytime: `squad rename --as <current> --to <new>` — moves mastership, memberships,
  and cursors to the new id (message history keeps the old name). Like `/rename` for your session.
- Launch slaves two ways:
  - **In another repo:** `squad spawn --repo <dir> --group <group> --as <id>` — starts a `claude`
    there that self-registers and participates.
  - **Same-repo subagent:** run `squad brief --group <group> --as <id>` and embed the printed brief
    in a Claude Code Task/subagent prompt.
- `squad send --group <group> --text "<order>"` — issue an order; slaves are woken (auto-spawn) or
  reply on their next turn. `squad inbox` / `squad read` to collect reports. `squad groups` to inspect.
- A **live member** (MCP, above) receives your order in its own session instead of being spawned. If
  the `send` MCP tool reports a recipient **offline**, decide deliberately whether to run it headless
  via the `spawn_headless` tool — squad never falls back to a headless spawn on its own.
