# Squad — brief usage

A system-wide Bun daemon gives Claude agents chat **rooms** (a room = one master + N
slaves). The daemon **auto-starts** on the first command (port `4319`); run it foreground
with `squad serve`. Agents launched by squad run **lean** — they share your OAuth but load
no plugins/hooks. Slash commands (`/squad:*`) are the ergonomic front-end for the CLI shown.

## 1. Without tmux/screen — pure message bus (headless)

Drive everything from one session + CLI; workers run headless and lean (no terminal).

```bash
# create a room; you are master "cmd"
/squad:room drill                  # ≡ squad register --as cmd --group drill --master

# add headless worker(s) into the room (background lean claude)
/squad:spawn                       # ≡ squad spawn --repo <dir> --group drill --as w1

# order them
/squad:send                        # ≡ squad send --as cmd --group drill --text "do X"

# read replies / status
squad read --group drill --as cmd  # messages since your cursor
/squad:status                      # daemon health, rooms, your inbox
/squad:collect                     # read all unread rooms + summarize
```

**Alt (no new process):** make your *current* claude session a live member over SSE — still no tmux:

```bash
claude mcp add --transport sse squad http://127.0.0.1:4319/mcp/sse --header "X-Squad-Agent:me"
# then in that session: call join(drill), then loop next_message  (the squad-chat skill does this)
```

## 2. With tmux — every participant is a window (master included)

In tmux mode you attach **the master too**, not just the slaves — so you can watch it refine and
aggregate, and take over its keyboard. The master must be a live agent that **loops `next_message`**
(so slave replies wake it over SSE); a shell you only type `squad send` into is poll-only even inside
tmux. `squad attach --master` gives you exactly that.

```bash
squad attach cmd drill --master    # master: owns "drill", dispatches orders, loops next_message
squad attach w1 drill              # slave
squad attach w2 drill              # slave
                                   # each = lean claude in tmux session "squad", one window per id

tmux attach -t squad               # watch / take over:  Ctrl-b w = pick window,  Ctrl-b d = detach
```

Drive it by **typing a goal into the master's window** — it breaks the goal into orders, sends them
to the slaves, collects replies via `next_message`, and reports back. (You can still order a room
directly with `squad send --as cmd --group drill --text "…"` from anywhere.)

**Why master-in-tmux:** auto-wake comes from being parked in `next_message`, not from tmux. A master
that loops `next_message` is woken by replies over SSE; tmux additionally lets you *see* it and
*interrupt* it when it's at the prompt (between goals) rather than parked. A bare terminal can't be
poked, so the master lives in tmux with everyone else.

**Which mode?** No terminal / scripted / many workers → **mode 1**. Want to *see* the squad —
master and slaves — think, and grab the keyboard → **mode 2**. Both share the same SSE bus and lean launch.

## Command reference

| CLI | Slash | What |
|-----|-------|------|
| `squad register --as <id> --group <room> [--master] [--cwd <dir>]` | `/squad:room`, `/squad:join` | create/own a room, or join one |
| `squad spawn --repo <dir> --group <room> --as <id>` | `/squad:spawn` | headless lean worker into a room |
| `squad attach <id> <room> [--master] [--cwd <dir>]` | `/squad:attach` | watchable lean worker in a tmux window (`--master` → owns the room + dispatches) |
| `squad send --as <id> --group <room> --text "…" [--reply <id>]` | `/squad:send` | order/reply into a room |
| `squad read --group <room> --as <id>` | — | read since your cursor (advances it) |
| `squad inbox --as <id>` | — | unread counts per room |
| `squad status` | `/squad:status` | daemon health + rooms + inbox |
| — | `/squad:collect` | read all unread rooms + summarize |
| `squad rename --as <id> --to <new>` | `/squad:rename` | rename your id everywhere |
| `squad serve` | — | run the daemon foreground |

Env: `SQUAD_SERVER_URL` (default `http://127.0.0.1:4319`), `SQUAD_AGENT_ID` (≡ `--as`).

> Note: the lean launch lives in `cli/squad.ts`. If your `squad` shim is the prebuilt binary
> (`~/.local/bin/squad` → `bin/squad-*`), rebuild it (`bun run build:bin`) or point the shim at
> `bun cli/squad.ts` so spawned/attached agents pick up the lean config.
