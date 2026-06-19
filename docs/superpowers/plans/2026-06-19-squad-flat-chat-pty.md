# Squad redesign — flat chat app + pty notification

## Context

squad evolved into a coordination *bus* with a recursive master/slave hierarchy, an
SSE+MCP transport, a blocking `next_message` loop, and (vestigial) budget/auto-spawn
machinery. The owner's verdict: it's over-built. **squad is just a group chat.**

Two decisions drive this redesign:

1. **Flat chat, no roles in the engine.** Strip master/slave entirely — exploration
   confirmed `master_id` is *pure metadata the engine never reads* (dispatch/router treat
   all recipients equally). Role-play ("who's the boss") is the agents' job, via prompts —
   not squad's. This matches every real multi-agent framework researched (AutoGen, Swarm,
   A2A): a "master" is a prompt-level role, never an engine concept.
2. **Notification via pty, drop SSE/MCP.** Today a member must sit *blocked* in a
   `next_message` loop — a dedicated listener that can do nothing else. Instead: a member is
   any normal `claude` session running inside tmux; when a peer posts, the daemon **injects
   the message straight into the member's terminal** (`tmux send-keys`). No polling, no
   blocking loop, no MCP.

**Owner's one explicit concern (the central problem):** if squad types into the input box
while the human is mid-typing, the two texts merge → both corrupted, agent confused. The
design must mitigate this.

Outcome: squad reduces to `{rooms, members, messages, read-cursors}` + pty delivery. A large
net deletion (SSE, MCP, dispatch, router, budget, auto-spawn, master, dm/group split all go).

---

## Architecture

**Member model** — squad still *launches nothing*:
- A member is a `claude` running **inside tmux** (so `$TMUX_PANE` + `$TMUX` are set).
- `squad join <name> <room>` (run in that pane) self-registers `(name, room, pane=$TMUX_PANE,
  socket=$TMUX[0])`.
- **Identity (B2 — load-bearing):** Claude's Bash calls **don't persist env between turns**, so
  the id can't live in `$SQUAD_AGENT_ID`. Instead `join` records the `pane→name` mapping, and
  every later `squad` subcommand resolves *its own* id from `$TMUX_PANE` (via a `GET /whoami?pane=`
  read; fallback `--as`) and sets the `X-Squad-Agent` header from it. The daemon keeps
  `resolveAgent(headers)` (`auth.ts:5`) — header identity is **HTTP-level, not MCP-specific, so it
  survives the MCP removal**. So `squad msg send` knows who's sending with no per-session setup.
- **Send** = agent runs `squad msg send <room> "<text>"` (a Bash call).
- **Receive** = daemon `tmux send-keys` the message into the agent's pane; the agent treats
  it as a user turn and replies via `squad msg send`.
- A lightweight `squad-chat` skill teaches the convention.

**Two watermarks (both tables already exist — reuse):**
- `delivered(room, agent, seq)` = "injected into the pane up to N." Advanced by delivery;
  drives retry. *Currently plumbed but unused — this redesign finally uses it.*
- `cursors(room, agent, seq)` = "agent has read up to N." Advanced by `squad msg read`.
  Injected-but-unread = `cursor < delivered`; backlog stays available.

### Sequence (send → deliver)

```
Agent A (pane %5)         squad daemon (HTTP :4319)          Agent B (pane %8)
   | squad msg send ops "hi"        |                                |
   |-- POST /rpc {msg.send} ------->|                                |
   |                                | appendMessage(ops, A, "hi")    |
   |                                | deliverRoom(ops, sender=A)     |
   |                                |   recipients=[B]               |
   |                                |   paneAlive(%8)? --capture-->  |
   |                                |   idle & box empty? (regex)    |
   |                                |   yes -> send-keys %8 -l TEXT ->| "[squad #ops from A] hi"
   |                                |          send-keys %8 Enter --->| (submits as a turn)
   |                                |   setDelivered(ops, B, N)      |
   |<--- 200 {seq:N} ---------------|                                |
   |                                |                       B replies:|
   |                                |<-- POST /rpc {msg.send} -------- | squad msg send ops "got it"
   |  inject into A's pane %5 <------| deliverRoom(ops, sender=B)     |

If B's pane is BUSY/typing at send time -> deliverRoom skips B (watermark frozen);
the flush timer (~1.5s) re-checks B and injects once it's idle. Nothing is lost.
```

### Call graph

```
POST /rpc {method:"msg.send"}        (http.ts — replaces the dispatch() call)
  ├─ messages.appendMessage()
  └─ deliver.deliverRoom(db, room, senderId)
       ├─ channels.recipientInfos(room, senderId)      # repurposed: returns {agent,pane,socket,status}
       └─ per online member with a pane:
            ├─ deliver.paneAlive(socket,pane)           → tmux has-session / list-panes
            │     └─ dead → mark membership offline
            ├─ deliver.paneIsIdleAndEmpty(socket,pane)  → tmux capture-pane + regex gate
            ├─ messages.unreadFrom(room, agent, getDelivered(...))
            ├─ deliver.inject(socket,pane,text)         → tmux send-keys -l … ; send-keys Enter
            └─ registry.setDelivered(room, agent, feed[last].seq)   # B1: max seq INJECTED, not a re-read maxSeq

setInterval (index.ts boot)
  └─ deliver.flushAll(db)                               # retries busy/just-idle panes
       └─ rooms where delivered < maxSeq → same per-member logic
```

---

## Data model (`src/db.ts`)

**Extend `memberships`** (pane is a property of a member's seat; reuses existing
join/leave/rename/delete cascades):

```sql
memberships (
  channel_id TEXT, agent_id TEXT,
  pane TEXT,          -- $TMUX_PANE at join, e.g. "%3"; NULL = send-only / non-tmux
  tmux_socket TEXT,  -- split($TMUX, ",")[0]; NULL = default tmux server
  status TEXT NOT NULL DEFAULT 'online',  -- 'online' | 'offline' (pane died)
  PRIMARY KEY (channel_id, agent_id)
)
```

**Keep:** `messages`, `cursors`, `delivered`, `channels(id,name,group_name,next_seq,created_at)`,
`agents(id,name,description,card_json,created_at)`.

**Drop:** `channels.{master_id, turn_budget, kind, dm_key}`; `agents.{auto_spawn,
spawn_disabled, session_id, token_hash}`; the `ALTER TABLE … ADD master_id/group_name` block.

**Migration:** single-user dev tool — **fresh schema, no migration**. Back up the existing
`~/.squad/squad.db` (test rooms drill/ops/whirick) to `~/.squad/squad.db.bak` and let a new
db create on next `serve`. (The current prod daemon is already dead; rooms are throwaway.)

---

## Delivery subsystem (`src/deliver.ts` — new)

tmux primitives (socket-parameterized; lifted from the proven removed `squad attach`, git
`1beb671`). The runner is **injected** (default `Bun.spawnSync`) so `deliver.test.ts` can pass a
fake — mirrors the `attachImpl`/`spawnImpl` DI pattern already in `cli/squad.ts` (S4):

```ts
type Run = (args: string[]) => { stdout: Buffer; exitCode: number };
const tmux = (run: Run, sock, args) => run([...(sock?["-S",sock]:[]), ...args]);  // run defaults to a=>Bun.spawnSync(["tmux",...a])
inject(run,sock,pane,text){ tmux(run,sock,["send-keys","-t",pane,"-l",text]); tmux(run,sock,["send-keys","-t",pane,"Enter"]); }
```

**Idle gate (the race mitigation — `paneIsIdleAndEmpty`):** `capture-pane -p -t <pane>`, then
**two gates, both must hold**:
- (a) **not busy** — no spinner / "esc to interrupt" line, and
- (b) **input box empty** — the `>` prompt line has nothing typed after it.

Inject only when idle+empty; otherwise leave the `delivered` watermark untouched so the flush
loop retries. **Re-capture immediately before `inject`** and abort if the screen changed
(shrinks the TOCTOU window).

> ⚠️ **The regexes in (a)/(b) are the one piece requiring on-target calibration** — the exact
> idle-footer string, spinner string, and input-box line marker must be pinned from a real
> `capture-pane -p` of an idle vs. busy `claude` pane **on Rocky Linux** (cannot be validated
> on WSL). This is a 5-minute calibration step during implementation, not a design risk.

**Inject format** (single line so the trailing `Enter` submits cleanly — newlines in content
are flattened to spaces / messages joined with ` ¶ `):

```
[squad #ops from alice] build is green  (reply: squad msg send ops "…")
```

**`deliverRoom(db, room, sender)`** — runs **synchronously** (all tmux via `Bun.spawnSync`, no
`await`), which is exactly what makes each member's read-feed → inject → advance-watermark
**atomic** against the flush timer (no interleave, so no double-inject). For each
`recipientInfos` member `online` with a non-null pane: `paneAlive`? (dead → flip
`status=offline` for that pane across all rooms); `paneIsIdleAndEmpty`? (no → skip, watermark
frozen); else `feed = unreadFrom(…, getDelivered)`, `inject(feed)`, then
**`setDelivered(db, room, agent, feed[last].seq)`** — advance only to the **max seq actually
injected**, never a fresh `maxSeq()` (**B1**: a message arriving between the read and the advance
would otherwise be silently skipped). **No cross-room dedup** (**S2**): a member in two rooms gets
one inject *per room*, each its own turn — combining them would risk advancing one room's
watermark for content delivered under another room's.

**Residual race — accepted, with cheap recovery:** the watermark only advances *after* a
successful `send-keys`, and the message is always in SQLite — so a corrupted merge loses
nothing: `squad msg read <room>` returns the clean text. The idle-gate already excludes the
mid-keystroke case in the common path (a chat member sitting at an idle prompt).
`// ponytail: best-effort idle-gate + re-capture; residual TOCTOU recovered via 'squad msg read'. Lock needs TUI cooperation that doesn't exist.`

---

## Retry loop + dead-pane (`src/index.ts`)

One `setInterval(flushAll, cfg.flushMs ?? 1500)` (`.unref()`), added in `boot()`. `flushAll`
runs the same per-member logic for any room where `delivered < maxSeq`, pre-gated by a single
`SELECT … WHERE delivered < next_seq-1` so caught-up panes cost one query, not a capture.
A failed `paneAlive` flips the member `offline`; re-running `squad join` in a reopened pane
UPSERTs `pane/status=online` (leaving `delivered` so backlog floods back — cap feed to last
~20 msgs to avoid dumping a huge history).

---

## API after the strip — hybrid JSON-RPC + read GETs (`src/http.ts`)

`buildApp` deps drop `sse`. Clean rule: **reads = plain GET (curl-debuggable); mutations =
JSON-RPC `POST /rpc`.**

**JSON-RPC** — one endpoint `POST /rpc`, hand-rolled dispatch (~20 lines, no SDK): parse
`{id, method, params}`, `switch(method)`, return `{id, result}` or `{id, error:{code,message}}`.
This *removes* the manual URL route-table/regex matching in `http.ts` (a net simplification).
**Guards preserved (S3):** the `/rpc` handler first does `me = resolveAgent(headers)` → 401 if
absent (http.ts:49), and keeps the per-method `isMember` checks (`msg.send`/`cursor.advance`/
`room.delete`/`member.remove`; http.ts:73,90,114,130,141) — collapsing routes must not drop the
auth/membership semantics. Methods (verb-oriented, matching squad's ops):

| method | params | action |
|---|---|---|
| `msg.send` | `{room, text}` | `appendMessage` → **`deliverRoom`** (replaces `dispatch`) |
| `room.join` | `{room, pane, socket}` | UPSERT pane registry, `status=online` |
| `room.create` | `{name, group?}` | create-or-join |
| `room.delete` | `{room}` | delete + cascade |
| `member.add`/`member.remove` | `{room, agent}` | seat / unseat |
| `agent.register`/`agent.rename` | `{id,name,…}` / `{from,to}` | registry |
| `cursor.advance` | `{room, seq}` | mark read |

**Plain GET (reads, kept for curl):** `GET /health`, `GET /inbox?agent=`,
`GET /groups/:room/messages?since=`, `GET /groups` (list rooms+members), `GET /groups/:room`,
`GET /whoami?pane=` (pane→agent id, for CLI identity resolution — B2).

**Deleted:** `GET /events` + `sseResponse`, `POST /groups/:room/master`, the old per-mutation
POST/DELETE routes (folded into `/rpc`), all `master`/`masterId`/`autoSpawn` fields. (Internal
path strings stay `/groups`; user-facing noun is `room`.) The CLI builds JSON-RPC requests for
mutations and GETs for reads — a thin `rpc(method, params)` helper.

---

## What to DELETE

**Whole files:** `src/sse.ts`, `src/mcp.ts`, `src/dispatch.ts`, `src/router.ts` (+ their
`test/*.test.ts`).

**Within files:** `channels.ts` — drop `chargeTurnBudget`/`grantBudget`; repurpose
`recipientInfos` to join `memberships` → `{agentId,pane,socket,status}` (drop `autoSpawn`/
`spawnDisabled` from `RecipientInfo`, channels.ts:7,82-87); **remove the `UPDATE channels SET
master_id=NULL` line in `removeMember`** (channels.ts:68). `groups.ts` — delete `setMaster` + all
`masterId` (incl. from `Group`/`listGroups`); **change `createGroup` signature** to drop both the
`masterId` param and the `GroupsCfg.turnBudget` arg (groups.ts:6,15,24,54). `registry.ts` — drop
`auto_spawn`/`spawn_disabled` cols + the `master_id` UPDATE in `renameAgent`; **change
`registerAgent` signature** to drop the `ValidationCfg` param (registry.ts:12) now validation is
trivial; **keep** `getDelivered`/`setDelivered` (now used). `types.ts` — drop `SpawnConfig`,
`budgetBodySchema`, `dmBodySchema`, `createRoomSchema`/`addMemberSchema` (replaced by RPC param
schemas), reshape `sendBodySchema`; shrink `validateAgentCard` to a **cfg-less** `{id,name,
description?}` and drop `workdirRoot`/`allowedTools`/`envDenylist` from `ValidationCfg`. `config.ts`
— drop `turnBudget`, `drainGraceMs`, `workdirRoot`, `allowedTools`, `envDenylist`
(config.ts:5,7,29,35-36); these also drop from `AppCfg` (http.ts:13). `index.ts` —
`Sse`/`mcpMount`/`/mcp` fork. `package.json` — drop `@modelcontextprotocol/sdk` (zod stays).

**CLI (`cli/squad.ts`):** delete `installAccountMcp`/`uninstallAccountMcp`, the `mcp` noun,
`shell-init`, `squad claude`, and all `--master`/`room set <master>` plumbing. **Add**
`squad join <name> <room>` (reads `$TMUX_PANE`/`$TMUX`; `room.join` registers name+pane+socket;
errors clearly if `$TMUX` unset). **Add identity helper `myId()` (B2):** resolves the caller's id
via `GET /whoami?pane=$TMUX_PANE` (fallback `--as`) and sets the `X-Squad-Agent` header — used by
`msg send`/`msg read`/`inbox`/`cursor` (since env doesn't persist between Bash calls). `room`/
`member` CRUD stay. (Non-tmux members allowed **send-only** via `--as`: `pane=NULL`, never
injected, they `squad msg inbox` manually.)

**Coupling to handle in one commit:** `sse.ts`'s type is imported by `http.ts`+`mcp.ts`+
`dispatch.ts`; `dispatch.ts` by `http.ts`+`mcp.ts`; do the deletions together so types don't
dangle. `removeMember`/`deleteGroup`/`renameAgent` already cascade `memberships`+`delivered`,
so pane columns clean up for free.

**Docs/skill rewrite:** `skills/squad-chat/SKILL.md` (the convention: "peer messages arrive as
`[squad #room from X]`; reply with `squad msg send`; `squad join` once, inside tmux"). Rewrite
`commands/join.md`, `commands/member.md`, `commands/room.md`, `docs/usage*.md`; delete
`commands/mcp.md`.

---

## Implementation phases

1. **Strip** — delete the 4 files + master/budget/auto-spawn/dm code + mcp/shell-init/claude
   CLI verbs + dead deps; delete obsolete tests. (tsc-clean checkpoint.)
2. **Schema** — pane columns on `memberships`; drop dead columns; fresh-db note.
3. **deliver.ts** — tmux primitives, idle gate, `deliverRoom`, `flushAll`, `inject`.
4. **Wire** — JSON-RPC `/rpc` dispatch (`msg.send`→`deliverRoom`, `room.join`→pane registry,
   room/member/agent/cursor methods) + the read GETs; `index.ts` flush timer; CLI `rpc()`
   helper + `squad join`.
5. **Skill/docs** — squad-chat convention + command docs.
6. **Verify** (see below).

### Execution strategy — hybrid (sequential core, parallel tail)

**Stage A — sequential core (one agent / main session).** Phases 1→2→3→4 in order: the files
interlock and types must stay coherent (the sse/mcp/dispatch/router deletion + `registerAgent`/
`createGroup`/`RecipientInfo` signature changes are one logical unit). Checkpoint after each:
`bunx tsc --noEmit` (src+cli) stays green. **Do NOT split this across agents/worktrees** — for
~1,300 LOC the merge/reconcile cost exceeds any speedup.
- A1 Strip (P1)→tsc · A2 Schema (P2)→tsc · A3 `deliver.ts` (P3)→tsc · A4 Wire `/rpc` + index
  flush + CLI (P4)→tsc.

**Stage B — parallel fan-out (only after A is tsc-green).** Dispatch concurrent agents on
**disjoint files** (no worktrees needed — each owns one file, zero shared state):
- one agent per test rewrite — `deliver`(new), `types`, `groups`, `registry`, `channels`,
  `config`, `http`, `crud`, `e2e` — each against the final signatures;
- one agent for docs/skill (P5: squad-chat skill, join/member/room/usage docs, delete `mcp.md`).

**Stage C — converge (one agent).** Full `bun test` green, then the on-target live e2e + regex
calibration (Verification below).

---

## Verification

- **Unit (anywhere, incl. WSL):** `bun test`. Add `deliver.test.ts` with an **injected fake
  tmux runner** (S4 — mirror the `attachImpl`/`spawnImpl` DI pattern) asserting: idle→inject +
  watermark advances **to the fed seq**; busy→skip + watermark frozen; **a message arriving
  mid-deliver is NOT skipped (B1)**; dead-pane→offline; retry-on-next-flush; sender never gets own
  message; a member in two rooms gets one inject **per room** (S2). Add a `cli.test.ts` case that
  `squad msg send` resolves its id from `$TMUX_PANE` via `/whoami` and sets `X-Squad-Agent` (B2).
  **Test fallout (full list):** *delete* `test/{sse,mcp,dispatch,router}.test.ts`; *rewrite*
  `test/{http,crud,e2e}.test.ts` (stripped surface), `test/types.test.ts` (spawn-security
  validation → trivial card), `test/groups.test.ts` (drop master/setMaster/createGroup-master),
  `test/registry.test.ts` + `test/channels.test.ts` (new `registerAgent` sig + `recipientInfos`
  shape), `test/config.test.ts` (drop `turnBudget` assertion); `db/auth/messages/retention/
  serverLifecycle/rename` tests survive (`rename` just loses its `master_id` line). Target:
  src+cli tsc-clean, all tests green.
- **Live e2e (on target Rocky Linux only — NOT WSL):**
  1. One-time **regex calibration**: `tmux capture-pane -p` of an idle and a busy `claude` pane;
     pin the idle-footer / spinner / input-box markers in `paneIsIdleAndEmpty`.
  2. Two `claude` sessions in tmux windows; each runs `squad join demo`.
  3. From A: `squad msg send demo "ping"` → confirm it lands in B's input as
     `[squad #demo from A] ping` and B (per skill) replies via `squad msg send` → A receives it.
  4. **Race check:** start typing in B's box, then `squad msg send demo "x"` from A → confirm
     squad **defers** (no merge) and injects only after B's box goes empty; `squad msg read demo`
     shows the clean message regardless.
  5. Kill B's pane → A's next send marks B offline, message queues; reopen + `squad join` → flush
     floods backlog.

> On approval, copy this plan to the repo convention path
> `docs/superpowers/plans/2026-06-19-squad-flat-chat-pty.md` (plan mode only permits editing the
> file above for now).

---

## Risks / open

1. **Idle/empty-box regex** — lowest confidence; pinned by the one-time on-target calibration
   in Verification. Everything else is mechanical.
2. **Residual TOCTOU** — owner-acknowledged; mitigated (idle-gate + re-capture + watermark-on-
   success + `msg read` recovery), not eliminated. Accepted for a single-user tool.
3. **`send-keys -l` multiline** — flatten feeds to one line; calibrate alongside risk 1 in case
   claude submits on an embedded newline.
4. **tmux socket / pane-id reuse** — handled via stored `$TMUX` socket + `paneAlive`; recycled
   pane ids are low-probability and self-heal on re-join.
