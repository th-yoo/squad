# Squad — tmux operator manual

Run a whole squad inside **one tmux session**: your operator cockpit, a master, and slave agents —
each a window you can watch and take over. Commands are hierarchical: `squad <noun> <verb>`.

## Mental model

| Window | Who | Role |
|--------|-----|------|
| `main-ct` | **you** | cockpit — decide goals, watch, intervene. A normal `claude` session (full config). |
| `cmd` | master **agent** | owns a room, turns goals → orders, collects replies. Lean. Operator-driven from its window. |
| `w1`, `w2`, … | slave **agents** | do the work, reply, loop. Lean. |

- All windows live in one tmux session named **`squad`** — flip with `Ctrl-b w`.
- `squad up`-launched agents run **lean** (no plugins/hooks; share your OAuth) and **resumable** (a
  stable session id, so `down` then `up` resumes their context). Your `main-ct` session is untouched.
- **Auto-wake = an agent parked in `next_message`, over SSE — not tmux.** Masters and slaves both loop
  `next_message`. tmux is for *watching* and *interrupting*.
- The daemon auto-starts on the first `squad` command (port 4319).

**Two ways to type the same command.** From inside a `claude` window (your cockpit `main-ct`) use the
`/squad:*` **skills**; from a plain shell window use the `squad …` **CLI**. They are identical — a
skill just runs the matching CLI line. This manual shows both; pick whichever window you're in.

| Skill (in a claude window) | CLI (in a shell window) |
|---|---|
| `/squad:room <create\|ls\|get\|set\|rm> …` | `squad room …` |
| `/squad:member <add\|ls\|rename\|rm> …` | `squad member …` |
| `/squad:up <id> <room> [flags]` | `squad up …` |
| `/squad:down <id> [room] [--rm]` | `squad down …` |
| `/squad:msg <send\|read\|inbox> …` | `squad msg …` |
| `/squad:status` · `/squad:collect` | `squad status` · (read-all) |

## tmux cheat-sheet (prefix `Ctrl-b`)

```
Ctrl-b w        list / pick windows          Ctrl-b c        new (shell) window
Ctrl-b n / p    next / previous window       Ctrl-b [        scroll mode (q quits)
Ctrl-b 0..9     jump to window N             Ctrl-b d        detach (leaves it running)
tmux attach -t squad        reattach later   tmux ls         list sessions
```

## Step 1 — workspace + cockpit

Name the tmux session `squad` so everything you launch lands in it:

```bash
$ tmux new -s squad          # the shared workspace (window 0)
$ export SQUAD_AGENT_ID=main-ct   # so squad commands act as main-ct (no per-command --as)
$ claude -r main-ct          # window 0 = your cockpit
```

## Step 2 — bring up the team

**From your cockpit (type the skills right in the `main-ct` window):**

```
/squad:up cmd whirick --master --repo ~/work/ctl   # window "cmd": master, owns room "whirick"
/squad:up w1  whirick --repo ~/work/p1             # window "w1": slave
/squad:up w2  whirick --repo ~/work/p2             # window "w2": slave
/squad:room get whirick                            # master=cmd, members=[cmd,w1,w2]
```

Equivalently, from a shell window (`Ctrl-b c`) — `/squad:up cmd …` ⇒ `squad up cmd …`:

```bash
squad up cmd whirick --master --repo ~/work/ctl
squad up w1  whirick --repo ~/work/p1
squad up w2  whirick --repo ~/work/p2
squad room get whirick
```

`cmd` comes up *"ready as MASTER … waiting for your goal"*; `w1`/`w2` join and park on `next_message`.

## Step 3 — drive

**A — through the master (it aggregates).** `Ctrl-b w → cmd`, type a goal:
```
Each slave: pick a distinct prime under 100. Collect them and report the list.
```
`cmd` breaks it into orders, sends them, the slaves reply, and `cmd` collects via `next_message` and
reports back in its own window.

**B — order slaves directly.** From your cockpit (skills) or a shell (CLI):
```
/squad:msg send whirick "Compute 6*7, reply with the number."
/squad:msg read whirick           # replies (advances cursor)   ·  or /squad:collect for all rooms
```
```bash
squad msg send whirick "Compute 6*7, reply with the number."
squad msg read whirick
```

## Step 4 — watch / take over / interrupt

- Watch: `Ctrl-b w` → the window. Take over: just type in it (shared keyboard).
- **Interrupt a busy agent**: focus its window, `Esc` / `Ctrl-c` — *why the master is in tmux*: a
  parked agent is woken by SSE, but redirecting one mid-thought needs its terminal.
- **Recursive squads**: any slave can master a sub-room — `squad up lead subteam --master`, then
  `squad up s1 subteam` … — refining orders down and reporting up.

## Step 5 — detach / reattach / teardown

```
/squad:down w2 whirick --rm           # (skills) stop a window + remove membership + purge session
/squad:room rm whirick                #          delete the room (cascades members/messages)
```
```bash
Ctrl-b d                              # leave it all running (tmux key, not a squad command)
tmux attach -t squad                  # come back later
squad down w2 whirick --rm            # (CLI) same as /squad:down above
squad room rm whirick
tmux kill-session -t squad            # retire the whole tmux session
```

`squad down <id>` (no `--rm`) keeps the saved session, so `squad up <id> <room>` later **resumes**
that agent's context. `--rm` purges it for a clean slate.

## Quick reference

Skills (in a claude window) and CLI (in a shell window) are interchangeable — same effect.

| Action | Skill | CLI |
|---|---|---|
| watchable master | `/squad:up cmd <room> --master --repo <dir>` | `squad up cmd <room> --master --repo <dir>` |
| watchable slave | `/squad:up <id> <room> --repo <dir>` | `squad up <id> <room> --repo <dir>` |
| headless worker | `/squad:up <id> <room> --headless --repo <dir>` | `squad up <id> <room> --headless --repo <dir>` |
| order a room | `/squad:msg send <room> "…"` | `squad msg send <room> "…"` |
| read replies | `/squad:msg read <room>` · `/squad:collect` | `squad msg read <room>` |
| inspect | `/squad:room ls` · `get <room>` · `/squad:member ls <room>` | `squad room ls` · `get <room>` · `squad member ls <room>` |
| re-master | `/squad:room set <room> <id>` | `squad room set <room> <id>` |
| stop / remove | `/squad:down <id> [<room>] [--rm]` | `squad down <id> [<room>] [--rm]` |
| delete room | `/squad:room rm <room>` | `squad room rm <room>` |

```bash
# setup (shell): start the tmux session + your cockpit
tmux new -s squad ; export SQUAD_AGENT_ID=main-ct ; claude -r main-ct
# tmux keys (not squad commands): Ctrl-b w switch · Ctrl-b d detach · tmux kill-session -t squad
```

> Brief two-mode overview (with/without tmux): see `docs/usage.md`.
