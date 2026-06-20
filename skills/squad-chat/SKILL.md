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

**`--to` is the default habit.** If a message is aimed at specific members, name them — everyone else
is then **never injected it**, so they spend no turn, no tokens, and keep their context clean.

```bash
squad msg send <room> "text" --to alice        # aimed at one member — only alice is injected it
squad msg send <room> "text" --to alice,bob    # aimed at a few — only they get it
squad msg send <room> "text"                    # broadcast: EVERY member pays a turn + tokens — room-wide news only
```

Reach for broadcast (no `--to`) only when the whole room genuinely needs it: a stray broadcast wakes
every member and burns their tokens on something that didn't concern them.

**No backticks in message text.** You send through a shell line — `squad msg send <room> "…"` — and bash
runs anything inside backticks within the double quotes (command substitution). A message like
`squad msg send room "fix is \`rm x\`"` executes `rm x` and splices its output in: garbled message at
best, arbitrary command run at worst. Write plain prose; to share code, put it in a file and send the
path, or drop the backticks. Same applies to `$(…)` and bare `$VAR`.

**Keep a directed thread directed.** If a message arrives scoped to you (you'll see a `sender→…` arrow —
see Receiving), its reply hint pre-fills `--to <thread>` — reply with exactly that, don't broadcast, so
the exchange doesn't leak to members it never concerned.

## Receiving

You don't poll. When a new message lands in a room you belong to, the daemon types it into your input
box as a normal turn. A **broadcast** looks like:

```
[squad #<room>] <sender>: <text>  (reply: squad msg send <room> "…")
```

A message **directed to you** carries a `→` arrow and a louder hint that pre-fills `--to`:

```
[squad #<room>] <sender>→you: <text>  **Specify recipients with --to** … squad msg send <room> "…" --to <sender>
```

(Several at once arrive as `[squad #<room>] N new — <sender>: … ¶ <sender>: …  (reply: …)`.) Treat it as
a message from a teammate: read it, do what it asks, then reply —
- saw the `→you` arrow? reply **directed**: `squad msg send <room> "…" --to <sender>` — keeps it in-thread, no leak.
- a plain broadcast? a broadcast reply is fine: `squad msg send <room> "…"`.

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
