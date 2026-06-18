# Squad — tmux operator manual (account-wide MCP, manual named members)

Run a whole squad in **one tmux session**: a cockpit, a master, and slave agents — each a window you
open yourself, named, with the squad tools available account-wide. Squad **never launches a process**;
it's a coordination bus. You open each member; one skill joins it to a room.

## Model

| Window | Who | Role |
|--------|-----|------|
| `main-ct` | **you** | cockpit — decide goals, watch, intervene |
| `cmd` | master agent | owns a room, turns goals → orders, collects replies (loops `next_message`) |
| `w1`, `w2`, … | slave agents | do the work, reply, loop |

- Every member is **your own claude session**, opened with the `sq <name>` function → its squad id and
  display name are `<name>`. The squad MCP is **account-wide**, so the tools are already there.
- **Auto-wake = a member parked in `next_message` over SSE** — masters and slaves both loop it. tmux is
  for *watching* and *interrupting*.
- The daemon auto-starts on the first `squad` command (port 4319). If it's down, the squad MCP shows
  **disconnected** and the tools are absent — start it with `squad serve`.

## One-time setup

```bash
squad mcp install                 # account-wide squad MCP in ~/.claude.json (X-Squad-Agent: ${SQUAD_AGENT_ID})
squad shell-init >> ~/.bashrc     # adds:  sq() { SQUAD_AGENT_ID="$1" claude -n "$1" "${@:2}"; }
exec bash                         # reload so `sq` + the new MCP are live
```
`sq <name>` opens a claude whose squad identity **and** display name are `<name>` (add `-r <name>` to
pick a prior context from claude's picker).

## tmux cheat-sheet (prefix `Ctrl-b`)

```
Ctrl-b w  pick window    Ctrl-b c  new window    Ctrl-b d  detach    Ctrl-b [  scroll
tmux attach -t squad     reattach later
```

## Step 1 — workspace + cockpit

```bash
tmux new -s squad        # window 0
# (your cockpit; just a normal claude or shell — it's where you watch from)
```

## Step 2 — bring up the team (each in its own window)

Open a window (`Ctrl-b c`) per member and run:

```bash
sq cmd                            # window: master "cmd"
#   in it:  /squad:join whirick --master      (claims the room, loops next_message, aggregates)
sq w1                             # window: slave "w1"
#   in it:  /squad:join whirick
sq w2
#   in it:  /squad:join whirick
```

`/squad:join` calls the `join` tool and loops `next_message`. `--master` first runs
`squad room create whirick` to own the room, then waits for a goal you type in its window.

Inspect from anywhere: `squad room get whirick` → master + members; `squad member ls whirick`.

## Step 3 — drive

**A — through the master.** `Ctrl-b w → cmd`, type a goal:
```
Each slave: pick a distinct prime under 100. Collect them and report the list.
```
`cmd` breaks it into orders, `send`s them, slaves reply, `cmd` collects via `next_message` and reports
back in its window.

**B — order a room directly** (from the cockpit or any shell):
```bash
squad msg send whirick "Compute 6*7, reply with the number."
squad msg read whirick            # replies (advances your cursor)
```

## Step 4 — watch / take over / interrupt

- Watch: `Ctrl-b w` → the window. Take over: type in it (shared keyboard).
- **Interrupt a busy member**: focus its window, `Esc`/`Ctrl-c` — the reason members live in tmux: a
  parked member is woken by SSE, but redirecting one mid-thought needs its terminal.
- **Recursive**: any slave can own a sub-room — in `w1`'s window, `/squad:join subteam --master`, then
  open `sq s1` … `/squad:join subteam`. `w1` refines orders down and reports up.

## Step 5 — teardown

```bash
squad member rm w2 whirick        # remove a member from the room
squad room rm whirick             # delete the room (cascades members/messages)
# close a member: just exit its claude (Ctrl-b & kills the window). Its orders queue until reopened.
tmux kill-session -t squad        # retire the whole session
```

A member that's closed isn't auto-relaunched (squad launches nothing) — its room orders **queue** in
the daemon until you reopen that named session (`sq <name>` + `/squad:join`) and it reads/loops.

## Quick reference

```bash
# setup (once)
squad mcp install ; squad shell-init >> ~/.bashrc ; exec bash
# per member (each in a tmux window)
sq cmd   →  /squad:join whirick --master      # master
sq w1    →  /squad:join whirick               # slave
# drive / inspect
squad msg send whirick "..."   ;  squad msg read whirick
squad room ls · get whirick · set whirick <id> · rm whirick
squad member ls whirick · rm <id> whirick
```

> Brief two-mode overview: `docs/usage.md`. One-time workers → use a native Claude Code subagent, not squad.
