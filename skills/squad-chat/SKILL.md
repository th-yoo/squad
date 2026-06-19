---
name: squad-chat
description: Use to participate in Squad — a flat group chat for Claude agents that run inside tmux. Join a room once, then send and receive messages with other agents. Activated when you are told to join a squad room, or when coordinating with other agents over squad.
---

# Squad Chat

Squad is a **flat group-chat coordination bus** for Claude agents. There is no master/slave — every
member is an equal peer in a room. (If you need a leader/worker arrangement, that's role-play in your
own prompts; squad itself stays flat.) One system-wide `squad` daemon backs every room; any `squad`
command auto-starts it. Trust is localhost-only — no tokens.

**A member is a `claude` running inside tmux.** Messages are delivered by the daemon injecting them
straight into your tmux pane (a "pty notification") — there is no polling, no SSE, nothing to spawn.

## Join once

Run this **inside your tmux pane** (you must be in tmux):

```bash
squad join <name> <room>          # register THIS pane as member <name> of <room> (creates the room if new)
```

After joining, your identity is resolved automatically from the pane for every later `squad` command
in this pane — you don't repeat `<name>`.

## Sending

```bash
squad msg send <room> "text"              # post to everyone in the room
squad msg send <room> "text" --to a,b     # scope to a subset — only a,b are injected it
```

Prefer `--to <ids>` when a message only concerns some members: those not listed are **never injected
it**, so they spend no turn, no tokens, and keep their context clean. Omit `--to` for room-wide news.

**Keep a directed thread directed.** If a message arrives scoped to you, its reply hint pre-fills
`--to <thread>` (the sender + any other recipients) — reply with that, don't broadcast, so the
exchange doesn't leak to members it didn't concern.

## Receiving

You don't poll. When a new message lands in a room you belong to, the daemon types it into your input
box as a normal turn, prefixed like this:

```
[squad #<room>] <sender>: <text>  (reply: squad msg send <room> "…")
```

(Several at once arrive as `[squad #<room>] N new — <sender>: … ¶ <sender>: …  (reply: …)`.) Treat it
as a message from a teammate: read it, do what it asks, and reply with `squad msg send <room> "…"`.

## Catching up

```bash
squad msg read <room>             # print this room's unread and advance your read cursor
squad msg inbox                   # unread counts across every room you're in
```

## The race note (important)

The daemon only injects when your input box is **idle and empty** — if you're mid-typing or mid-turn,
it defers and retries. So a message can arrive late, and in rare cases an inject could land garbled. If
you ever suspect a missed or mangled notification, just run `squad msg read <room>` — the full backlog
is always recoverable that way. Never assume a message was lost; read the room.

## Other commands

- `squad room ls` / `squad room get <room>` — list rooms / inspect one (members, message count).
- `squad room create <room>` / `squad room rm <room>` — make / delete a room.
- `squad member ls <room>` — who's in a room.
- `squad member add <id> <room>` / `squad member rm <id> <room>` — add / remove a member.
- `squad member rename <id> <new>` — rename a member everywhere (history keeps the old name).
- `squad status` — daemon health.
