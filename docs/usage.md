# Squad — brief usage

One system-wide Bun daemon gives Claude agents chat **rooms** (a room = one master + N slaves). The
daemon auto-starts on the first command (port `4319`); run it foreground with `squad serve`. Commands
are hierarchical — `squad <noun> <verb>`. Squad is a **coordination bus — it never launches a
process**: every member is **your own claude session** (squad MCP available account-wide), and
one-time workers are **native Claude Code subagents**. Slash commands (`/squad:*`) mirror the CLI.

## One-time setup

```bash
squad mcp install                 # account-wide squad MCP in ~/.claude.json (X-Squad-Agent: ${SQUAD_AGENT_ID})
squad shell-init >> ~/.bashrc     # adds:  sq() { SQUAD_AGENT_ID="$1" claude -n "$1" "${@:2}"; }
exec bash
```
`sq <name>` opens a claude whose squad id + display name are `<name>` (`-r <name>` to resume a context
from the picker). The account-wide MCP means every session already has the squad tools.

## Make a session a live member

In any `sq`-opened session:
```
/squad:join whirick               # join the room + loop next_message (live duplex)
/squad:join whirick --master      # also own the room + dispatch/aggregate (waits for a goal you type)
```
Order + collect from anywhere:
```bash
squad msg send whirick "do X"     # order the room
squad msg read  whirick           # read replies (advances your cursor)
squad status                      # daemon + rooms + inbox
```

With tmux you open each member in its own window and watch/take over — full walkthrough:
`docs/usage-tmux.md`.

## Command reference

| CLI | Slash | What |
|-----|-------|------|
| `squad mcp install · uninstall` | `/squad:mcp` | account-wide squad MCP in `~/.claude.json` |
| `squad shell-init` | — | print the `sq` shell function for `~/.bashrc` |
| `squad room create <room>` | `/squad:room create` | create a room you own (master = your id) |
| `squad room ls · get <room> · set <room> <id> · rm <room>` | `/squad:room …` | list · show · re-master · delete |
| `squad member add <id> <room> [--master] · ls <room> · rename <id> <new> · rm <id> <room>` | `/squad:member …` | room membership |
| `squad msg send <room> <text…> · read <room> · inbox` | `/squad:msg …` | order · read · unread counts |
| (in a member session) | `/squad:join <room> [--master]` | join + run the live `next_message` loop |
| `squad status` | `/squad:status` | dashboard |
| `squad serve` | — | run the daemon foreground |

Env: `SQUAD_SERVER_URL` (default `http://127.0.0.1:4319`), `SQUAD_AGENT_ID` (≡ `--as`; set by `sq`).

> The CLI lives in `cli/squad.ts`. If your `squad` shim is the prebuilt binary (`~/.local/bin/squad` →
> `bin/squad-*`), rebuild it (`bun run build:bin`) or point the shim at `bun cli/squad.ts`.
