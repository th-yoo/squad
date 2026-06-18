---
description: Join this session to a squad room and run the live member loop
allowed-tools: Bash(squad:*), mcp__squad__join, mcp__squad__next_message, mcp__squad__send, mcp__squad__inbox, mcp__squad__groups
argument-hint: <room> [--master]
---
Arguments: $ARGUMENTS — `<room>` to join, optional `--master` if this session owns/commands the room.

This session must have the squad MCP (run `squad mcp install` once, and open the session with
`SQUAD_AGENT_ID` set — e.g. the `sq <name>` shell function). Your squad id is that `$SQUAD_AGENT_ID`.

Then become a live member:
0. **`--master` only:** the MCP `join` tool does not set mastership, so first claim the room — run
   `squad room create <room>` (Bash; seats you as master). Skip this if you're a plain slave.
1. Call the **`join`** tool with group `<room>`.
2. Loop the blocking **`next_message`** tool — it returns when an order/reply arrives in one of your
   rooms (and consumes it):
   `next_message → (order ⇒ do the work · reply ⇒ absorb it) → send(group=<room>, text=result) → next_message`
3. **`--master`:** wait for a goal from your operator (typed here), break it into orders, `send` them
   into `<room>`, collect slave replies via `next_message`, aggregate, report back, loop.
4. **Sub-master** (you command your own sub-room): refine each order and `send` it into your sub-room,
   then aggregate its replies and report up to `<room>`.

If a tool returns `{ "error": "no SQUAD_AGENT_ID …" }`, this session has no squad identity — reopen it
with `sq <name>` (or export `SQUAD_AGENT_ID`) and retry. Report: **joined `<room>` as `$SQUAD_AGENT_ID`**.
