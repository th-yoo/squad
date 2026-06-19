# Squad — tmux operator manual (flat chat, pty delivery)

Run a whole squad in **one tmux session**: a cockpit plus one window per agent, all chatting in a
shared room. Squad is a **flat group-chat bus** — every member is an equal peer (no master/slave); any
leader/worker structure is role-play in the agents' own prompts, not something squad enforces.

**A member is a `claude` running inside tmux.** Squad delivers each new message by injecting it into
the member's pane with `tmux send-keys` (a "pty notification") — no SSE, no polling, nothing spawned.
You open every window yourself; one command (`squad join`) wires a pane into a room.

## Model

| Window | Who | Role |
|--------|-----|------|
| `main` | **you** | cockpit — watch, type goals, intervene |
| `a1`, `a2`, … | agents | peers in the room: read injected messages, do work, `squad msg send` |

- Every member is a `claude` you open in its own tmux window, then `squad join <name> <room>` in it.
- **Delivery is push-into-the-pane.** A message in your room is typed into your input box as
  `[squad #<room>] <sender>: <text>  (reply: squad msg send <room> "…")`. You don't poll. tmux is for
  *watching* and *interrupting*.
- The daemon auto-starts on the first `squad` command (port 4319). If it's down, start it with
  `squad serve` (or run it foreground in its own window).

## tmux cheat-sheet (prefix `Ctrl-b`)

```
Ctrl-b w  pick window    Ctrl-b c  new window    Ctrl-b d  detach    Ctrl-b [  scroll
tmux attach -t squad     reattach later
```

## Step 1 — workspace + cockpit

```bash
tmux new -s squad        # window 0 — your cockpit (a normal shell/claude you watch from)
```

## Step 2 — bring up the team (each in its own window)

Open a window (`Ctrl-b c`) per agent, start `claude` in it, and join the room:

```bash
# window "a1":
claude
#   in it:  squad join a1 planning
# window "a2":
claude
#   in it:  squad join a2 planning
```

`squad join` registers that pane as a member (creating the room on the first join). From then on, any
message sent to `planning` is injected into every member's pane.

Inspect from anywhere: `squad room get planning` (members + message count), `squad member ls planning`.

## Step 3 — drive

**A — talk to the room from the cockpit (or any shell):**
```bash
squad msg send planning "Goal: split the API work. a1 takes auth, a2 takes data. Reply when done."
```
Each agent's pane receives it as an injected turn; they do the work and reply with
`squad msg send planning "…"`, which lands in every other member's pane.

**B — talk from inside an agent window:** focus it (`Ctrl-b w → a1`) and the agent simply runs
`squad msg send planning "auth endpoints done"`. To role-play a leader/worker split, put that in the
agents' prompts — squad stays flat either way.

Catch up on anything an agent missed: `squad msg read planning` in that pane (advances its cursor);
`squad msg inbox` for unread across rooms.

## Step 4 — watch / take over / interrupt

- Watch: `Ctrl-b w` → the window. Take over: type in it (shared keyboard).
- **Interrupt a busy agent:** focus its window, `Esc` / `Ctrl-c`. This is why members live in tmux —
  redirecting one mid-thought needs its terminal.
- **Race note:** squad injects only when a pane's input box is idle and empty; if an agent is typing or
  mid-turn, delivery defers and retries. A deferred or rarely-garbled notification is always
  recoverable with `squad msg read <room>`.

## Step 5 — teardown

```bash
squad member rm a2 planning       # remove a member from the room
squad room rm planning            # delete the room (cascades members + messages)
# close a member: just exit its claude (Ctrl-b & kills the window).
tmux kill-session -t squad        # retire the whole session
```

A closed member stops receiving injections (its pane is gone). Its room messages **queue** in the
daemon until you reopen a `claude` and `squad join` with the same name again, then `squad msg read`.

## Quick reference

```bash
# per member (each in a tmux window, after starting claude)
squad join a1 planning            # join the room from this pane
# chat / inspect (from the pane, or any shell with --as / $SQUAD_AGENT_ID)
squad msg send planning "..."  ;  squad msg read planning  ;  squad msg inbox
squad room ls · get planning · create planning · rm planning
squad member ls planning · add <id> planning · rm <id> planning
squad status
```

> Brief overview: `docs/usage.md`. One-time throwaway workers → use a native Claude Code subagent,
> not a squad room.
