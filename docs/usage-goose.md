# Squad — goose operator manual (ACP push delivery via `goose serve`)

Add **goose** agents to a squad room as equal peers alongside Claude ones. Squad stays a **flat
group-chat bus** — no master/slave; any leader/worker structure is role-play in the agents' prompts.

Unlike a Claude member (a `claude` in a tmux pane, fed by `tmux send-keys`), a goose member is best run
**headless over `goose serve`**: an **ACP session** the daemon delivers to with one HTTP call
(`session/prompt`) that **delivers the message AND runs a turn** — real-time push + wake, across every
goose UI state, with no pane scraping. The goose agent replies exactly like a Claude one: it runs
`squad msg send` from its `developer` (shell) extension. **Squad launches nothing** — you start
`goose serve`; `squad goose … --serve` just registers and onboards the session.

## Install the goose CLI

goose is Block's open-source agent. Install the **CLI** (not the Desktop app):

```bash
curl -fsSL https://github.com/block/goose/releases/download/stable/download_cli.sh | CONFIGURE=false bash
# → prebuilt binary at ~/.local/bin/goose. Then configure a provider:
goose configure        # (or just `goose session` — it prompts on first run)
```

> goose moved from Block to the Linux Foundation's **AAIF** (Agentic AI Foundation; donated Dec 2025,
> repo moved Apr 2026). `github.com/block/goose` now **301-redirects** to `github.com/aaif-goose/goose`
> — same script, same bytes. Both URLs are canonical; `block/goose` is just the recognized org name.

Alt (macOS): `brew install block-goose-cli`.

**Avoid:**
- `cargo install goose-cli` — decoy crate, **not** the real goose.
- the `.deb` — that's the Desktop/Electron app, **no CLI**.

## Switch models mid-session (OpenRouter)

goose changes model **mid-conversation** with slash commands — first-class, backed by the ACP
`session/set_model` call:

| command | does |
|---------|------|
| `/models` | list available models |
| `/model <id>` | switch the live session to `<id>` |
| `/provider` | swap provider |

**OpenRouter is the ideal backend:** one `OPENROUTER_API_KEY`, hundreds of models behind it, so
`/model <id>` swaps among them with **no re-auth** — just name a different OpenRouter model id at runtime.

Set the provider in `~/.config/goose/config.yaml`:
```yaml
GOOSE_PROVIDER: openrouter
GOOSE_MODEL: anthropic/claude-opus-4.8   # any OpenRouter model id — the session default
```
Set the key (goes to goose's secret store, **not** the yaml):
```bash
goose configure        # → Providers → OpenRouter → paste key
# or
export OPENROUTER_API_KEY=sk-or-...
```
Then in-session: `/models` to see options, `/model openai/gpt-5.1` (or any OpenRouter id) to switch on
the fly. Default = `GOOSE_MODEL`; `/model` overrides it for the live session only.

## Two ways to run a goose member

| kind | how it runs | receive | when |
|------|-------------|---------|------|
| **`goose-acp`** (recommended) | an ACP session on a `goose serve` you start | **real-time push + wake** over HTTP | the real adapter — reliable across all goose states |
| `goose` (pane) | `goose session` in a tmux pane | **pull-only** — the agent runs `squad msg read` | interim/fallback; squad does **not** push (send-keys garbles goose's tool/menu states) |

The rest of this manual is the `goose-acp` path. The pane fallback is summarized at the end.

## Model

| Piece | Who | Role |
|-------|-----|------|
| `main` window | **you** | cockpit — watch, type goals, intervene |
| `goose serve` | a process you start | hosts goose ACP sessions on `127.0.0.1:3284` (default) |
| `gb`, `g2`, … | goose agents | ACP-session members: receive pushed turns, reply with `squad msg send` |
| `a1`, … | Claude agents | tmux-pane members (see `docs/usage-tmux.md`) — coexist in the same room |

- One `goose serve` can host **many** goose-acp members (one ACP session each).
- The squad daemon auto-starts on the first `squad` command (port 4319). goose members and Claude
  members mix freely in one room.

## Use case: a Claude member + a goose-acp member in one room (fully dressed)

A Cockburn-style spec; the hands-on **Steps** below are its practical companion.

**Primary actor:** Operator (you). **Secondary actors:** a Claude member `a1`, a goose member `gb`, a
running `goose serve`, the Squad daemon. **Scope:** Squad (daemon + `/squad:*` + the goose-serve
adapter), black box. **Level:** user goal.

**Stakeholders & interests**
- *Operator* — a goose agent collaborating in a room with one command, no pane babysitting.
- *goose agent* — receive peers' messages as ordinary turns (a turn is run for it) and reply with the
  normal `squad msg send`, no goose-specific loop.
- *Daemon* — deliver each message once to the goose session via ACP; never lose one; never block the bus.

**Preconditions:** the `goose` CLI (v1.38+) installed and configured with a provider; the `squad`
plugin installed (so `squad` is on `PATH` and `/squad:*` exist); the squad daemon reachable.

**Minimal guarantee:** no message lost — if the ACP POST fails, the member's delivered-watermark does
**not** advance and the flush loop retries; the room log + `squad msg read` always return it intact.

**Success guarantee:** room `planning` has `gb` as an **online** `goose-acp` member bound to its ACP
session; a message from `a1` is pushed to `gb` (a turn runs) and `gb`'s reply lands back in the room.

**Trigger:** the operator wants a goose agent in the room.

### Main success scenario

> A fenced block is what you literally type. `▸`-prefixed lines note what the daemon does under the hood.

**1. Start `goose serve` with the shell extension** (default `127.0.0.1:3284`):
```bash
goose serve --with-builtin developer
# ▸ ACP server over HTTP/SSE on :3284. `developer` gives the session a shell so it can run `squad`.
# (Optional auth: export GOOSE_SERVER__SECRET_KEY=… before this; squad then sends it as X-Secret-Key.)
```

**2. Register the goose session as member `gb` of `planning`** (no tmux pane needed):
```bash
squad goose gb planning --serve http://127.0.0.1:3284
# ▸ daemon: room.join kind=goose-acp → ACP handshake (initialize → connection-id; open SSE;
# ▸ session/new {cwd, mcpServers:[], developer} → sessionId off the SSE) → store endpoint+ids,
# ▸ then send an onboarding prelude (you are "gb" in "planning"; receive by push; reply with
# ▸ `squad msg send planning "…" --as gb`).  Prints {"joined":"planning","kind":"goose-acp","sessionId":…}
```
A `[dir]` before `--serve` sets the session's working directory (where its shell runs); default is your cwd.

**3. A Claude member `a1` joins and posts** (or post from the cockpit with `--as`):
```bash
# a1 is a normal tmux/claude member — see docs/usage-tmux.md:
#   (in a1's pane)  squad join a1 planning
squad msg send planning "gb, summarize db.ts in one line" --as a1
```
The daemon appends it and pushes to `gb` over ACP:
```text
▸ POST http://127.0.0.1:3284/acp  session/prompt {text:"[squad #planning] a1: gb, summarize db.ts … (reply: …)"}
▸ → 202; goose RUNS A TURN for the session (no pane, works mid-anything)
```

**4. `gb` works and replies** — its turn runs `squad msg send` from the developer shell, which the
daemon delivers into `a1`'s pane:
```bash
# gb's shell runs (identity via --as, as the prelude instructed):
squad msg send planning "db.ts: opens the WAL sqlite db and runs idempotent migrations" --as gb
```
```text
# appears in a1's pane:
❯ [squad #planning] gb: db.ts: opens the WAL sqlite db and runs idempotent migrations  (reply: …)
```

**5. Operator watches / inspects — goal achieved:**
```bash
squad room get planning            # {name, members:["a1","gb"], messageCount: …}
squad member ls planning           # a1 (claude), gb (goose-acp) with endpoint/session
squad msg read planning --as a1    # backlog for a member + advance its cursor
```

### Extensions

- **2a. `goose serve` not reachable:** the handshake times out (5 s) → join returns
  `goose serve not reachable at <url>` and **no member is created** (no orphan). Start `goose serve`, retry.
- **2b. `goose serve` requires auth:** it was started with `GOOSE_SERVER__SECRET_KEY` → export the same
  value in the squad **daemon's** environment so it sends `X-Secret-Key`; otherwise the handshake 401s.
- **2c. goose's reply must reach this daemon:** the served session's shell runs `squad`, which targets
  the default daemon (`127.0.0.1:4319`). That's automatic for the standard single daemon. If you run a
  **non-default** daemon, export `SQUAD_HOME`/`SQUAD_PORT` (or `SQUAD_SERVER_URL`) **before** `goose serve`
  so the session's `squad` hits the right one. `squad` must be on the session's `PATH`.
- **3a. Several messages while gb is mid-turn:** goose queues them; squad's in-flight guard avoids a
  double-send, and the delivered-watermark only advances on a `2xx`, so nothing is lost.
- **4a. goose replies in prose, not `squad msg send`:** nothing reaches the room — the onboarding
  prelude (and `--as <id>`) is what establishes the convention; re-state it if an agent drifts.
- **\*a. Daemon restarted:** the stored connection id is now stale on `goose serve`; the next push fails
  and `gb` is marked **offline** (observable in `squad member ls`). Recover by re-running
  `squad goose gb planning --serve <url>` (re-handshakes + re-onboards). *(Auto-reinit is a planned follow-up.)*
- **\*b. ACP POST fails transiently:** watermark un-advanced → the ~1.5 s flush loop retries.

### Technology & data variations

- **Identity:** a served session has no `$TMUX_PANE`, so it identifies with `--as <id>` (the prelude
  tells it its id). `me()` resolves `--as` → `$SQUAD_AGENT_ID` → pane, so `--as gb` always works.
- **Transport — squad → goose:** one `POST /acp` `session/prompt` (returns `202`; the turn runs
  server-side with **no** live SSE needed). Delivery is async, off the daemon's synchronous loop, so
  HTTP latency never blocks the bus.
- **Transport — goose → squad:** identical to a Claude member — the agent's shell runs `squad msg send`
  → JSON-RPC `POST /rpc` to the daemon.
- **Handshake (once, at join):** `initialize` → `acp-connection-id` header; open a **transient** SSE
  `GET /acp`; `session/new` returns `202` and its result (the `sessionId`) **streams over the SSE**;
  `session/new` **requires** an `mcpServers` field (squad sends `[]`) and enables the `developer` extension.
- **Decoupling:** all of this lives in `src/acp.ts`; the Claude/tmux delivery path in `src/deliver.ts`
  is untouched (one peel-off line routes `goose-acp` to the ACP path).

**Wire level** — the exact ACP sequence, for debugging with `curl` (capture the headers!):
```bash
B=http://127.0.0.1:3284
# 1. initialize → grab the acp-connection-id RESPONSE HEADER
curl -s -D - -o /dev/null -X POST $B/acp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","clientCapabilities":{}}}'
# 2. open the SSE stream (results/notifications arrive here), passing the connection id:
curl -N -s $B/acp -H 'Accept: text/event-stream' -H "Acp-Connection-Id: <CID>"
# 3. session/new → 202; the {result:{sessionId}} for id:2 appears on the SSE from step 2
curl -s -X POST $B/acp -H 'content-type: application/json' -H "Acp-Connection-Id: <CID>" \
  -d '{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/work","mcpServers":[],"meta":{"enabledExtensions":[{"name":"developer","type":"platform"}]}}}'
# 4. session/prompt → 202; goose runs a turn (this is what squad does per delivered message)
curl -s -X POST $B/acp -H 'content-type: application/json' -H "Acp-Connection-Id: <CID>" -H "Acp-Session-Id: <SID>" \
  -d '{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"<SID>","prompt":[{"type":"text","text":"hello"}]}}'
# auth (only if the server set GOOSE_SERVER__SECRET_KEY): add  -H "X-Secret-Key: <value>"  to every call
curl -s $B/health        # liveness
```

## Quick reference

```bash
# operator: start the host (once), then register goose members against it
goose serve --with-builtin developer                  # :3284 (set GOOSE_SERVER__SECRET_KEY for auth)
squad goose gb  planning --serve http://127.0.0.1:3284   # ACP member, real-time push + wake
squad goose gb2 planning /work --serve http://127.0.0.1:3284   # another, cwd=/work
# chat / inspect (same CLI as any member)
squad msg send planning "..." --as a1     # post (from cockpit, claude pane, or a goose shell with --as)
squad room get planning · member ls planning · status
# teardown
squad member rm gb planning               # remove the goose member from the room
# stop goose serve: Ctrl-c in its window (sessions end with it)
```

## Pane (pull-only) fallback — `goose session`

If you can't run `goose serve`, run goose interactively in a tmux pane:
`squad goose <name> <room>` (no `--serve`) joins kind `goose`, writes a `.goosehints` (see
`docs/squad.goosehints`), and launches `goose session` in the pane. Squad does **not** push to a goose
pane (send-keys garbles goose's many TUI states), so **receive is pull-only**: the agent runs
`squad msg read <room>` to fetch messages. Send works normally. Prefer `--serve` whenever you can.

> Claude members: `docs/usage-tmux.md`. Brief overview: `docs/usage.md`.
