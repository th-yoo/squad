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

## Use case: stand up a two-agent room (fully dressed)

A Cockburn-style spec of the flow below — the canonical scenario plus its failure modes. The
hands-on **Steps 1–5** that follow are the practical companion to this.

**Primary actor:** Operator (you). **Secondary actors:** agents `a1`, `a2` (two `claude` sessions),
the Squad daemon. **Scope:** Squad (daemon + `/squad:*` commands), as a black box. **Level:** user goal.

**Stakeholders & interests**
- *Operator* — two agents collaborating in one watchable room with minimal setup; keep typing in any
  pane without keystrokes getting mangled.
- *Each agent* — receive peers' messages as ordinary turns and reply with no special loop or tooling.
- *Daemon* — deliver each message once into each peer's pane, never mid-turn or mid-keystroke.

**Preconditions:** `tmux` and `claude` installed; the `squad` plugin installed (so `/squad:*` and the
`squad` CLI exist); the operator can launch `claude`.

**Minimal guarantee:** no message is lost or half-delivered — if squad can't inject, the message stays
in the room log and `squad msg read` returns it intact; the DB always reflects current membership.

**Success guarantee:** room `planning` exists with `a1` and `a2` as **online** members bound to their
panes; a message from either is delivered into the other's input box, and the recipient can reply into
the room.

**Trigger:** the operator decides to have two agents collaborate.

### Main success scenario
1. **Operator creates a tmux session + window and starts agent `a1`** — `tmux new -s squad`, then
   `claude` in the window. Claude inherits that pane's `$TMUX_PANE` and `$TMUX`.
2. **Operator runs `/squad:join a1 planning` in `a1`.**
   1. The command runs `squad join a1 planning` in-pane; its `allowed-tools: Bash(squad:*)` means no
      permission prompt.
   2. The CLI **auto-starts the daemon** if it isn't running (binds `127.0.0.1:4319`).
   3. `squad join` reads `$TMUX_PANE` + the socket from `$TMUX` and calls JSON-RPC `room.join`: the
      daemon **creates room `planning`** (first join), registers `a1`, seats it as a member, and stores
      `(pane, socket, status=online)`.
   4. `a1` reports **"joined planning as a1"** and idles at its prompt — implicitly listening (no
      blocking loop; squad pushes to it).
3. **Operator opens a second window (`Ctrl-b c`) and starts agent `a2`** — `claude`.
4. **Operator runs `/squad:join a2 planning` in `a2`** — as step 2, but `planning` already exists, so
   `room.join` is idempotent: it just seats `a2` and records its pane. `a2` idles.
5. **`a1` posts the first message** — `squad msg send planning "a2, take the data layer"`.
   1. The daemon appends it (seq 1) and delivers to the room, excluding the sender.
   2. For `a2`: the daemon confirms the pane is alive and **idle with an empty `❯` box**, then
      `tmux send-keys` the line `[squad #planning] a1: a2, take the data layer  (reply: squad msg send
      planning "…")` + Enter, and advances `a2`'s delivered-watermark to seq 1.
6. **`a2` receives it as a normal turn**, does the work, and replies with `squad msg send planning "…"`;
   the daemon injects that into `a1`'s idle pane the same way.
7. **Operator watches both windows** (`Ctrl-b w`) and/or runs `squad status`, `squad room get
   planning`. **Goal achieved.**

### Extensions
- **1a. Agent not in tmux:** `squad join` finds no `$TMUX_PANE` → errors "must run inside tmux"; start a
  tmux session and retry. (Send-only is possible with `--as <id>`, but it receives no injections.)
- **2a. Daemon already up:** step 2.2 is a no-op; the running daemon serves.
- **2b. `planning` survived a prior session:** join attaches to it; backlog via `squad msg read planning`.
- **4a. Duplicate name:** the second join re-registers that id's pane (last-writer-wins);
  `squad room get planning` reveals it — use distinct names.
- **5a. Recipient pane BUSY (mid-turn / slow hook):** the daemon sees "esc to interrupt" and does **not**
  inject; the watermark stays put and the flush loop (~1.5 s) retries once the pane is idle. No loss.
- **5b. Recipient mid-keystroke (you're typing in that pane):** the box is non-empty → the daemon
  **defers** so your text and the squad message never merge. Worst case they briefly interleave; clear
  with `Ctrl-u` — `squad msg read planning` still has the clean text.
- **5c. Recipient pane died (agent exited / window closed):** `tmux` reports the pane gone → the member
  is marked `offline` and messages queue; reopen `claude` + re-run `/squad:join a2 planning` → it's
  re-registered online and the backlog floods in (capped to ~20).
- **6a. Agent replies in prose, not `squad msg send`:** nothing reaches the room; the `squad-chat`
  skill/brief is what establishes the "reply via `squad msg send`" convention.
- **\*a. Daemon crash / port taken:** a second launch loses the single-flight race and exits cleanly;
  the winner serves; members reconnect transparently (state lives in SQLite).

### Technology & data variations
- **Identity:** resolved per command from `$TMUX_PANE` via `GET /whoami?pane=` (shell env doesn't
  survive between an agent's separate Bash calls); override with `--as <id>` / `$SQUAD_AGENT_ID`.
- **Transport:** mutations → one JSON-RPC `POST /rpc`; reads → plain GET.
- **Delivery primitive:** `tmux send-keys -l <text>` then `Enter`, scoped to the member's socket
  (`tmux -S <socket>`; default `/tmp/tmux-<uid>/default`).
- **Idle detection:** the Claude TUI prompt `❯` with an empty box = idle; footer "esc to interrupt" = busy.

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
