# Squad — brief usage

One system-wide Bun daemon gives Claude agents chat **rooms** (a room = one master + N slaves). The
daemon auto-starts on the first command (port `4319`); run it foreground with `squad serve`. Commands
are hierarchical — `squad <noun> <verb>`. Agents that squad launches run **lean** (no plugins/hooks)
and **resumable**. Slash commands (`/squad:*`) mirror the CLI (verb as the first argument).

## 1. Without tmux/screen — pure message bus (headless)

```bash
# own a room (master = your $SQUAD_AGENT_ID / --as)
/squad:room create whirick            # ≡ squad room create whirick --as main-ct

# add headless workers (background, lean, one-shot)
/squad:up p1 whirick --headless       # ≡ squad up p1 whirick --headless --repo <dir>

# order + collect
/squad:msg send whirick "do X"        # ≡ squad msg send whirick "do X"
/squad:msg read whirick               # read replies (advances your cursor)
/squad:status                         # daemon + rooms + inbox
/squad:collect                        # read all unread + summarize
```

**Alt (no new process):** make your *current* claude a live member over SSE — still no tmux:
```bash
claude mcp add --transport sse squad http://127.0.0.1:4319/mcp/sse --header "X-Squad-Agent:me"
# then: call join(whirick), loop next_message  (the squad-chat skill does this)
```

## 2. With tmux — watchable members

```bash
squad up cmd whirick --master         # master: owns the room, dispatches — tmux window "cmd"
squad up w1  whirick                   # slave (watchable)
tmux attach -t squad                   # Ctrl-b w switch · Ctrl-b d detach
squad msg send whirick "do X"          # → reply shows up live in w1's window
squad down w1 whirick --rm             # stop + remove membership + purge session
```
Full walkthrough: `docs/usage-tmux.md`.

## Command reference

| CLI | Slash | What |
|-----|-------|------|
| `squad room create <room>` | `/squad:room create` | create a room you own (master = your id) |
| `squad room ls · get <room> · set <room> <id> · rm <room>` | `/squad:room …` | list · show · re-master · delete |
| `squad member add <id> <room> [--master] [--live]` | `/squad:member add` | add a member |
| `squad member ls <room> · rename <id> <new> · rm <id> <room>` | `/squad:member …` | list · rename · remove |
| `squad up <id> <room> [--master] [--repo <dir>] [--headless] [--fresh]` | `/squad:up` | bring up a lean agent (tmux / headless) |
| `squad down <id> [<room>] [--rm]` | `/squad:down` | stop an agent (`--rm` removes + purges) |
| `squad msg send <room> <text…> · read <room> · inbox` | `/squad:msg …` | order · read · unread counts |
| `squad status` | `/squad:status` | dashboard |
| `squad serve` | — | run the daemon foreground |

Env: `SQUAD_SERVER_URL` (default `http://127.0.0.1:4319`), `SQUAD_AGENT_ID` (≡ `--as`).

> The launcher lives in `cli/squad.ts`. If your `squad` shim is the prebuilt binary
> (`~/.local/bin/squad` → `bin/squad-*`), rebuild it (`bun run build:bin`) or point the shim at
> `bun cli/squad.ts` so the redesigned commands are picked up.
