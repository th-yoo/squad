# A2A Chat Server — Design Spec

**Date:** 2026-06-16
**Status:** v3.4 — FINAL. Architect review chain converged (findings 23→10→0→4→1→0): 3 rounds,
post-edit verification, a holistic whole-document pass (caught admin-token bootstrap, master-poke
exclusion, unreachable-state column, store/budget ordering), and a final consistency pass.
Verdict: **flawless, implementation-ready, ZERO remaining blockers.**
User decisions closed (§15): runs on WSL host; two-tier token auth. Awaiting user sign-off.

## 1. Purpose

A single-host server that gives Claude agents chat **channels** to talk to one
another. One **master** (an interactive Claude session) coordinates **N slave**
agents that the server spawns and resumes on demand. The protocol is custom but
**A2A-shaped** (agent cards, message envelopes) so it can grow toward the public
Agent2Agent spec later.

## 2. Decisions (locked)

| Area | Decision |
|---|---|
| Stack | TypeScript + Bun |
| Protocol | Custom, A2A-shaped (agent cards, message envelopes) |
| Topology | 1 master + N slaves |
| Channels | Group **rooms** + agent-id **DMs** |
| Wake | **Foundation:** server spawns `claude -p --resume`. **Optimization:** SSE "poke" for warm/connected agents. MCP = tools once alive, not the wake mechanism |
| Slave lifecycle | **Resumable** sessions: stable `claude` session id per slave, resumed via `--resume` |
| Storage | `bun:sqlite`, single file |
| Integration | Skill-driven `a2a` CLI/HTTP now; MCP/SSE adapter later |
| Deployment | **Monolith A** — one `bun start` process |

## 3. Trust & security model

Closed, single-host system; inputs and the spawn path (`claude -p`) are injection
surfaces, so trust is tiered.

- **Two token tiers.**
  - **Admin token** — a **server-level secret from config/env (`A2A_ADMIN_TOKEN`),
    provisioned at startup** (not a DB row). This solves the bootstrap chicken-and-egg:
    the operator/master holds `A2A_ADMIN_TOKEN` out-of-band and uses it to register the
    very first agent. Required to *mutate topology*: register/update/reset agent cards &
    tokens, create channels/rooms, add members, grant budget.
  - **Per-agent token** — minted by the server at card registration, stored as
    `agents.token_hash` (sha256), handed to a slave via env (`A2A_TOKEN`) at spawn.
    Scopes a caller to exactly one agent id. Used for send / fetch / advance-own-cursor
    / subscribe-SSE only.
  - **`auth.ts` verification:** `Authorization: Bearer <t>` → if `t == A2A_ADMIN_TOKEN`
    ⇒ **admin tier**; else if `sha256(t)` matches some `agents.token_hash` ⇒ **agent
    tier** scoped to that agent id (this is the authoritative `senderId`); else `401`.
    The master also registers itself as agent `master` to obtain a per-agent token for
    its own send/read/watch (admin token is only for topology mutation).
- **`senderId` is derived from the token, never from the request body.**
- **Read is membership-gated.** An agent token may read (`GET /channels/:id/messages`,
  `/inbox`) only channels it is a member of. Non-member or guessed channel id → 403.
- **`GET /agents` field projection (resolves NEW-M-3):** an agent token sees only
  `{id, name, description, capabilities}` for any agent (including itself). It never
  sees `session_id`, `token_hash`, or `card_json` internals (`cwd`, `env`,
  `allowedTools`, `systemPromptAppend`). Admin sees all.
- **Spawn-field allowlist** validated at registration:
  - `cwd` absolute and under configured `A2A_WORKDIR_ROOT`, else reject.
  - `env` keys rejected if in denylist (`LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_*`,
    `NODE_OPTIONS`, `BUN_*`, `PATH`); values length-capped.
  - `allowedTools` ⊆ server-configured allowlist.
  - `systemPromptAppend`, `wakePrompt` length-capped, stored verbatim.
- **No shell interpolation, ever.** All `claude` invocations use `spawn([...argv])`
  array form; prompts/paths are argv elements.
- Server binds **localhost** by default (`A2A_BIND`).

## 4. Architecture

One Bun process: HTTP API + SSE + `bun:sqlite` + spawn orchestrator. A Claude Code
**Skill** (`a2a-chat`) ships a thin bun **CLI** (`a2a`) wrapping the HTTP API.

```
            ┌────────────── a2a-server (one Bun process) ──────────────┐
 master ───►│ http ─► (router.plan, pure) ─► messages log (sqlite)     │
 (a2a CLI)  │   │         │ returns {pokes[], spawns[]}                 │
            │   │         ├─ pokes  → sse.poke()  + arm per-agent timer ┼─► warm slave
            │   │         └─ spawns → orchestrator.enqueue()            │
            │ registry (cards, agentId↔sessionId, tokens, cursors,     │   │
            │            delivered watermarks)   orchestrator ─► spawnWorker
            └──────────────────────────────────────────────────────────┘   │
                                   claude -p --resume <sid> ◄───────────────┘
```

### Internal modules (acyclic; resolves NEW-M-7, M-5)

| Module | Responsibility | Depends on |
|---|---|---|
| `db` | open sqlite; schema/migrations; `PRAGMA journal_mode=WAL, busy_timeout, foreign_keys=ON` | bun:sqlite |
| `registry` | **sole owner** of cards, `agentId↔sessionId`, `token_hash`, read `cursors`, `delivered` watermarks; token mint/verify/reset; spawn-field validation | db |
| `channels` | rooms + membership; DM = implicit 2-member channel; atomic turn-budget gate | db |
| `messages` | append-only per-channel log; monotonic `seq`; idempotent insert; canonical unread query | db, channels |
| `router` | **pure function** `plan(recipients, warmSet, message) → {pokes[], spawns[]}`. No I/O, no side effects | (types only) |
| `spawnWorker` | process lifecycle only: build argv, `spawn([...])`, capture `{exitCode, sessionId?, pid, stdout, stderr}`, enforce timeout | (pure; injected) |
| `orchestrator` | spawn **queue**, concurrency cap, DB single-flight, wake-set snapshot, watermark commit-on-success, drain-on-exit, retry/backoff, per-agent fallback timers, `noteAgentActivity()`. Calls `registry`, `messages`, `channels`, injected `spawnWorker` | registry, messages, channels, spawnWorker |
| `sse` | per-agent connection **set**; `poke()` to all of an agent's connections | (none) |
| `http` | REST + SSE routes; token-tier auth; zod; idempotency. **Drives side effects**: reads recipients+warmSet, calls `router.plan`, then `sse.poke`/`orchestrator.enqueue`; routes cursor advances to `orchestrator.noteAgentActivity` | all above |

**Why acyclic:** `router` is a pure planner with no dependencies — `http` gathers
inputs (recipients from `channels`, warm set from `sse`), calls `router.plan`, and
itself dispatches the resulting pokes/spawns. So no module both produces spawn jobs
*and* depends on `orchestrator` except `http`, which sits at the top. `orchestrator`
never depends on `sse` or `router`. `spawnWorker` is injected (fake in tests).

### Actors

- **Master** = interactive Claude session, registered as agent id `master`,
  `autoSpawn=false`, never spawned. Reads via `a2a inbox` / `a2a watch`.
- **Slave** = server-owned agent; resumed via `claude -p --resume <sid>`; uses the
  `a2a` CLI once alive.

## 5. Data model (`bun:sqlite`)

```sql
agents(
  id TEXT PRIMARY KEY,             -- normalized lowercase [a-z0-9_-]+ (§5.1)
  name TEXT, description TEXT, card_json TEXT,
  session_id TEXT,                 -- claude session uuid (source of truth = §7.1)
  token_hash TEXT,                 -- sha256 of per-agent token
  auto_spawn INTEGER NOT NULL DEFAULT 1,
  spawn_disabled INTEGER NOT NULL DEFAULT 0,   -- set after retries exhausted (§8); stops auto-wakes durably
  created_at INTEGER
);  -- admin tier is the env A2A_ADMIN_TOKEN (§3), not a DB column
channels(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL,        -- 'room'|'dm'
  name TEXT, dm_key TEXT UNIQUE,                   -- normalized "a|b"; NULL for rooms
  next_seq INTEGER NOT NULL DEFAULT 1,
  turn_budget INTEGER NOT NULL,                    -- set to A2A_TURN_BUDGET at creation; never NULL (§7.4)
  created_at INTEGER
);
memberships(channel_id TEXT, agent_id TEXT, PRIMARY KEY(channel_id, agent_id));
messages(
  id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, seq INTEGER NOT NULL,
  sender_id TEXT NOT NULL, role TEXT NOT NULL,     -- 'agent'|'system'
  kind TEXT NOT NULL, content_json TEXT NOT NULL, in_reply_to TEXT, ts INTEGER NOT NULL,
  UNIQUE(channel_id, seq)
);
CREATE INDEX msg_chan_seq ON messages(channel_id, seq);
cursors(channel_id TEXT, agent_id TEXT, last_seq INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(channel_id, agent_id));        -- READ position (slave advances)
delivered(channel_id TEXT, agent_id TEXT, last_seq INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(channel_id, agent_id));      -- DELIVERY watermark (orchestrator advances, §7.2)
spawn_runs(
  id TEXT PRIMARY KEY, agent_id TEXT, pid INTEGER, wake_set_json TEXT,  -- channels+snapshot seqs
  started_at INTEGER, ended_at INTEGER, exit_code INTEGER,
  status TEXT, error TEXT                           -- 'running'|'ok'|'fail'|'timeout'|'crashed'
);
CREATE INDEX sr_agent ON spawn_runs(agent_id, status);
CREATE UNIQUE INDEX sr_one_running ON spawn_runs(agent_id) WHERE status='running';
```

### 5.1 Identifiers & invariants
- **Agent id:** normalized lowercase `[a-z0-9_-]+` at registration.
- **`dm_key`:** two normalized ids sorted lexicographically, joined `a|b`.
- **`seq` non-dense:** gaps allowed; all consumers use `WHERE seq > ?`.
- **Canonical unread query:** `... WHERE channel_id=? AND seq > :last AND sender_id != :agent`
  (an agent never counts its own messages). Used by `inbox` (vs `cursors`) and the
  spawn condition (vs `delivered`).

### 5.2 Monotonic seq
One synchronous txn: (1) `INSERT` using `seq=(SELECT next_seq FROM channels WHERE id=?)`,
(2) `UPDATE channels SET next_seq=next_seq+1`. INSERT fails ⇒ no increment, no lost seq.
`UNIQUE(channel_id, seq)` is the backstop.

### 5.3 Idempotent send
`INSERT ... ON CONFLICT(id) DO NOTHING`; on conflict return the existing row
(same seq/ts) with `200`. Re-delivery of a message id is a no-op.

### 5.4 New-member watermark init (resolves NEW-m-4)
When admin adds an agent to a channel, initialize both `cursors` and `delivered`
rows for `(channel, agent)` to the channel's **current max(seq)** by default (join =
"start from now", no historical blast). `?backfill=1` on the add seeds them at `0`.

## 6. Envelopes & spawn

```ts
type Message = { id; channelId; seq; senderId; ts; role:"agent"|"system";
  kind:"text"|"task"|"result"|"event"; content:string|object; inReplyTo?; meta?; };
type AgentCard = { id; name; description?;
  spawn:{ mode:"resumable"; cwd; model?; systemPromptAppend?;
          allowedTools?:string[]; env?:Record<string,string>; wakePrompt?; };
  autoSpawn:boolean; sessionId?; capabilities?:string[]; };
```
Per-kind content documented informally (`text:{text}`, `task:{title,instructions}`,
`result:{summary,data?}`, `event:{type,payload?}`); field is opaque JSON for now.

## 7. Wake / message-flow

```
1. http: POST message (senderId from token); validate membership; messages.append (§5.2/5.3).
   The message is ALWAYS stored here, regardless of budget — persistence never depends on budget.
2. http: turn-budget gate (§7.4) — atomic decrement. If exhausted (rows_changed=0): the message
   from step 1 stays stored, but fire NO wakes and append one `system` "budget exhausted" note.
3. http: recipients = channels.recipients(channelId) − sender; warmSet = sse.warmAgents().
4. router.plan(recipients, warmSet, msg) → {
       pokes:  [ warm recipients — ANY autoSpawn ],     // notify every connected member, incl. master
       spawns: [ cold recipients WHERE autoSpawn=true AND NOT spawn_disabled ] }.
   autoSpawn gates COLD→spawn only; it never excludes a WARM member from being poked.
   So master (warm via `a2a watch`, autoSpawn=false) IS poked but never spawned.
5. http: for p in pokes → sse.poke(p); if p.autoSpawn → orchestrator.armFallback(p).
        for s in spawns → orchestrator.enqueue(s).
   (Fallback is armed only for autoSpawn agents — a missed poke to master needs no spawn.)
6. orchestrator dequeues under MAX_CONCURRENT_SLAVES, guarded by DB single-flight:
     - compute wake-set: channels where agent has unread (canonical query vs delivered);
       snapshot per-channel max(seq).
     - INSERT spawn_runs (status='running', wake_set_json, started_at, pid=NULL) — this
       INSERT *is* the single-flight lock (§7.1), acquired BEFORE spawn so two-phase on pid.
     - first spawn: claude --session-id <uuid> -p "<wakePrompt|default>"
       later:       claude -p --resume <uuid> "<wakePrompt|default>"
       argv array; env = filtered card.env + A2A_SERVER_URL, A2A_AGENT_ID, A2A_TOKEN.
     - once spawn() returns a pid: UPDATE the spawn_runs row with pid (§8 boot-kill needs it).
7. slave: a2a inbox → work → a2a read (advances cursor) → a2a send (reply).
8. on exit, spawnWorker returns {exitCode, sessionId?, pid}. orchestrator writes
   spawn_runs.ended_at + exit_code, then:
     - exit 0: registry.setSessionId (if first); COMMIT watermark = wake-set snapshot (§7.2);
       set spawn_runs.status='ok'; drain-check (§7.2).
     - exit≠0/timeout: DO NOT advance watermark; status='fail'/'timeout'; retry/backoff (§8).
```

### 7.1 Session-id ownership & single-flight (resolves C-2)
- Server generates a uuid; first spawn `--session-id <uuid>`, later `--resume <uuid>`.
  `registry` owns the field. **Source of truth = the `session_id` claude reports in
  `--output-format json`** — if claude ignores `--session-id` and returns a different
  id, store the returned one (resolves NEW-M-4). If exit≠0 with no parseable id,
  `session_id` stays null and the next attempt re-runs as a *first* spawn (fresh uuid),
  not `--resume`.
- **Single-flight is DB-backed:** a `spawn_runs` row `status='running'` is the lock;
  `sr_one_running` makes a 2nd concurrent spawn for the same agent fail fast. The
  insert-running-row is the same statement that asserts the lock (INSERT; unique
  violation ⇒ already running ⇒ skip) — no check-then-insert TOCTOU.
- **One transaction:** the spawn-condition check, the wake-set snapshot query, and the
  `spawn_runs` `status='running'` INSERT execute inside a **single SQLite transaction**,
  so a message arriving mid-sequence is either fully inside the snapshot or fully after
  it (and then caught by drain). A rejected concurrent spawn is *dropped intentionally*;
  its unread is re-covered by the winner's drain-on-exit or the §8 retry path — never lost.
- **Enqueue de-dup:** `orchestrator.enqueue(agentId)` is idempotent against the in-memory
  queue (a queued-but-not-running agent is not enqueued twice), so a fallback re-arm can't
  bloat the queue with duplicates.
- Concurrent `--resume` of one session assumed unsafe and prevented regardless.

### 7.2 Delivery watermark — commit-on-success, wake-set–scoped (resolves C-1, NEW-M-1, NEW-C-2)
- **Spawn condition (canonical — used by enqueue, drain-on-exit, and fallback re-eval):**
  enqueue iff `agent.autoSpawn = true AND agent.spawn_disabled = 0 AND ∃ msg with
  seq > delivered.last_seq AND sender_id != agent` in any channel the agent belongs to.
  (Same predicate §7 step 4 applies to `spawns[]`.)
- **Wake-set snapshot** at spawn start: the set of channels with unread + their
  current max(seq). Persisted in `spawn_runs.wake_set_json`.
- **Commit only on exit 0:** set `delivered.last_seq = snapshot` for each wake-set
  channel. A crashed/failed run commits nothing ⇒ those channels stay unread ⇒
  re-spawn (bounded by turn budget). This prevents burial of unread channels a crashed
  slave never read (NEW-M-1). The **drain-on-exit SELECT runs after the watermark COMMIT
  is durable** (same exit handler, ordered), so it sees the just-advanced watermarks and
  flags only messages beyond the snapshot.
- **Drain-on-exit** re-evaluates the spawn condition. A *successful* silent slave has
  its wake-set watermark advanced ⇒ no re-spawn (breaks the infinite loop, C-1).
  Messages that arrived *during* the run exceed the snapshot ⇒ drain re-spawns ⇒
  caught (NEW-C-2). Drain runs *before* status flips to 'ok' is irrelevant in a single
  orchestrator (sequential); a concurrent re-enqueue is rejected by `sr_one_running`.

### 7.3 Warm-poke fallback — one timer per agent (resolves M-4, NEW-M-2/M-6)
- `orchestrator.armFallback(agentId)`: if a timer for that agent already exists, no-op
  (coalesce — never N timers for N channels). Else set a timer `A2A_POKE_FALLBACK_MS`
  (default 30s).
- `orchestrator.noteAgentActivity(agentId)`: called by `http` on any `POST /cursors`
  advance by that agent; cancels the agent's pending fallback timer.
- On fire: re-evaluate spawn condition; if still unread, `enqueue(agentId)` (DB
  single-flight makes a redundant spawn harmless if the agent went warm-active).

### 7.4 Turn budget — atomic, per-channel, charged at send (resolves NEW-C-3, NEW-M-5)
- `turn_budget` is `NOT NULL`, initialized to `A2A_TURN_BUDGET` at channel creation.
- The gate (step 2) is a **single atomic statement**, independent of recipient count:
  `UPDATE channels SET turn_budget = turn_budget - 1 WHERE id=? AND turn_budget > 0`.
  `rows_changed=1` ⇒ wakes proceed; `rows_changed=0` ⇒ exhausted ⇒ the message (already
  stored in step 1) stays, post a `system` note, fire **no** wakes. No lost-update; no NULL ambiguity.
- This bounds slave↔slave ping-pong and makes **master-offline safe**. Admin resumes
  with `a2a budget grant` (`POST /budget`).

## 8. Failure, restart & lifecycle

- **Child PID tracking (resolves NEW-C-1):** `spawnWorker` records `pid` into
  `spawn_runs` at launch. Children are spawned **not detached** (die with the parent
  in the normal case).
- **Boot reconciliation:** for every `spawn_runs` row `status='running'`,
  **first SIGKILL its `pid`** (best-effort; no-op if already gone — optional hardening:
  cross-check `/proc/<pid>` start-time before killing to dodge the rare PID-reuse window)
  to guarantee no orphaned `--resume` survives, **then** mark `status='crashed'` and post a system
  note. Only after killing+marking does it re-evaluate the spawn condition (§7.2) and
  re-enqueue. Watermark + `sender_id != agent` make this idempotent and self-ping-free.
  The in-memory queue is volatile by design — boot reconciliation *is* its recovery.
- **Graceful shutdown:** on SIGTERM, stop accepting new spawns; wait up to
  `A2A_DRAIN_GRACE_MS` for in-flight to exit; SIGKILL any remaining tracked pids;
  leave their rows `running` ⇒ next boot reconciles them. New sends during shutdown are
  persisted, so nothing is lost.
- **Spawn fail/timeout:** write `spawn_runs` (`fail`/`timeout`, `ended_at`, `exit_code`);
  system note; capped retry/backoff (`A2A_SPAWN_RETRIES`); on exhaustion set
  `agents.spawn_disabled=1` (durable across restarts) so the spawn condition (§7.2) skips it.
  An admin re-enables by re-registering the card (clears `spawn_disabled`).
- **`claude -p` lifecycle (Q2):** relies on print-mode running to completion and
  exiting; `--output-format json` yields final result + `session_id`. Verified at impl
  via `claude --help`/probe (boot probe, M-1).
- **Retention (resolves STILL-m-3):** background prune of `messages` and `spawn_runs`
  older than `A2A_RETENTION_DAYS` (default 0 = keep all), preserving at least the last
  `A2A_RETAIN_MIN` per channel.
- **SSE multiplicity (resolves STILL-m-4):** `sse` keeps a *set* per agent; `poke()`
  fans out to all connections (master watching from two terminals just sees duplicates,
  harmless).
- **DB contention:** WAL + `busy_timeout`. **Bad input:** zod → 4xx.

## 9. HTTP API

Auth: **A**=admin, **g**=agent (own identity), **A|g**=either, **-**=open.

```
A    POST   /agents                    register/update card; mints per-agent token (returned once)
A    POST   /agents/:id/token-reset    re-mint per-agent token (resolves NEW-m-1)
A|g  GET    /agents | /agents/:id       g sees only {id,name,description,capabilities} (§3)
A    POST   /channels                   create room {name, members[]}
A    POST   /channels/dm                get-or-create DM {a,b} (atomic §9.1)
A    POST   /channels/:id/members       add member [?backfill=1] (§5.4)
g    POST   /channels/:id/messages      send → Message (idempotent body.id; senderId from token; membership-gated)
g    GET    /channels/:id/messages?since=seq   membership-gated; returns seq > since (exclusive)
g    GET    /inbox                       unread for caller across member channels; capped (§9.2)
g    POST   /cursors                     advance OWN read cursor {channelId,lastSeq} (validated §9.3); triggers noteAgentActivity
g    GET    /events                       SSE stream of pokes for caller
A    POST   /budget                       grant/raise channel turn_budget
-    GET    /health                        liveness + sqlite-open + claude-probe
```

### 9.1 Atomic DM
One txn: `INSERT ... ON CONFLICT(dm_key) DO NOTHING; SELECT WHERE dm_key=?`. Never 500s.

### 9.2 Inbox cap
Per channel: unread **count** + latest `A2A_INBOX_PEEK` (default 20) messages;
`?full=1&channel=X` paginates the rest. Bounds a woken slave's context.

### 9.3 Cursor-advance validation
Caller identity (token) == cursor `agent_id`; `lastSeq ≥ current last_seq` (no
rollback) **and** `≤ max(seq)` of channel (no phantom). Else 4xx.

## 10. CLI (`a2a`)

Reads env `A2A_SERVER_URL`, `A2A_AGENT_ID`, `A2A_TOKEN`. Always sends a client `--id`
(UUID) for idempotency.

```
a2a register --card card.json            (admin)
a2a channel create --name X --members a,b,c   (admin)
a2a dm <agentId>                         (admin)
a2a send --channel X --text "..." [--reply <msgId>] [--id <uuid>]
a2a inbox                                unread summary (counts + peek); does NOT advance
a2a read --channel X                     fetch + advance own cursor (= GET ?since=cursor, then POST /cursors)
a2a fetch --channel X --since N
a2a watch [--channel X]                  SSE stream (master)
a2a budget grant --channel X --turns N   (admin)
```

## 11. The Skill (`a2a-chat`)

`skill/a2a-chat/SKILL.md` — woken-slave protocol (resolves Q7):

> You are agent `$A2A_AGENT_ID`. New activity arrived. (1) `a2a inbox`. (2) For each
> channel with unread, `a2a read --channel <id>` (reads **and** advances your cursor).
> (3) Do the work. (4) `a2a send --channel <id> --text "..."` to reply. Only `a2a read`
> advances your cursor — always call it for channels you act on.

**Why `a2a read` matters — context correctness, *not* spawn liveness.** The orchestrator's
re-spawn decision is driven by the `delivered` watermark (§7.2), which advances on **every
exit 0** regardless of whether the slave called `a2a read`. So a slave that exits cleanly is
**not** re-spawned (no infinite loop), even if it stayed silent. What `a2a read` controls is
the slave's own `inbox`, computed against `cursors.last_seq`: a slave that never advances its
cursor will, on its *next* wake, see all previously-read messages again — stale, bloated
context and possible re-processing — instead of only the new ones. Hence SKILL.md makes
`a2a read` mandatory for any acted-on channel, for the slave's own context hygiene across
wakes. The hard backstop on runaway slave↔slave ping-pong is the per-channel **turn budget**
(§7.4), not the cursor.

**Prompt precedence (resolves NEW-m-2):** the server passes `card.wakePrompt ?? default
template` as the `claude -p` argument (server-side wake string). SKILL.md is the
agent-read behavior guide for the `a2a` workflow — a different layer, no conflict.

A master section covers `register`, `channel create`, recruiting slaves, broadcasting,
collecting via `a2a watch`.

## 12. Project layout

```
a2a/
  package.json    scripts: start, dev, test     tsconfig.json
  src/  index.ts (boot: db, claude-probe, http+sse, orchestrator, reconcile)
        db.ts registry.ts channels.ts messages.ts router.ts
        orchestrator.ts spawnWorker.ts sse.ts http.ts auth.ts types.ts config.ts
  cli/a2a.ts
  skill/a2a-chat/SKILL.md
  test/*.test.ts  bun test, :memory: sqlite, fake spawnWorker
  docs/superpowers/specs/
```

## 13. Testing strategy

- **Unit:** registry/channels/messages over `:memory:` sqlite.
- **Router (pure):** table-driven `plan()` — room/DM, sender exclusion, warm→poke vs
  cold→spawn, master excluded.
- **Orchestrator (fake `spawnWorker`):** argv; concurrency cap; DB single-flight
  rejection; wake-set snapshot; **watermark commit-on-success only** (crash ⇒ no
  advance ⇒ re-spawn — NEW-M-1 regression); drain-on-exit non-respawn for *successful*
  silent slave (C-1 regression); messages-arriving-during-run caught (NEW-C-2);
  fallback-timer coalescing + cancel-on-activity (NEW-M-2); session-id capture +
  ignored-`--session-id` fallback (NEW-M-4); retry/backoff.
- **Turn budget:** concurrent sends into `budget=1` channel ⇒ exactly one wake-set
  fires (NEW-C-3 regression).
- **Auth:** token-tier matrix; senderId-from-token; cursor-advance validation (C-4);
  card-field allowlist rejection (C-3); read-membership 403 (NEW-m-3);
  `GET /agents` projection hides internals (NEW-M-3).
- **Recovery:** running rows on boot ⇒ SIGKILL pid → mark crashed → idempotent,
  self-ping-free re-enqueue (C-2/NEW-C-1/M-7 regressions).
- **HTTP/SSE:** in-process server + fetch; SSE multiplicity fan-out.
- **CLI:** integration against in-process server.

> Per user rule "do not test locally; target is remote Rocky Linux": all tests use
> in-memory sqlite, no network, and a **fake `spawnWorker`** — safe anywhere. Real
> `claude -p` is the only env-sensitive part, gated behind the fake. **Confirm with
> user where the server itself runs** (§15).

## 14. Resolved design questions

| Q | Resolution |
|---|---|
| Q1 concurrent `--resume` safe? | Assumed unsafe; DB single-flight prevents it regardless (§7.1). |
| Q2 `claude -p` synchronous? | Assumed run-to-completion; drain on real exit; boot probe verifies flags (§8). |
| Q3 `senderId` source | Per-agent token, never body (§3). |
| Q4 who registers cards | Admin only (§3, §9). |
| Q5 master-offline | Slaves drain; atomic per-channel turn budget halts runaway (§7.4). |
| Q6 concurrency + queue durability | `MAX_CONCURRENT_SLAVES` configurable; recovery = boot reconciliation (§8). |
| Q7 inbox vs read advance | `inbox` non-advancing; `read` advances; liveness uses watermark not cursor (§7.2, §11). |
| Q8 slave create channels/agents? | No — admin only (§3). |

## 15. User decisions (closed)

1. **Runtime host:** `a2a-server` and the `claude -p` slaves it spawns run on **this
   WSL host**, where the `claude` CLI lives. The boot `claude --help`/probe (M-1) and
   `A2A_WORKDIR_ROOT` are configured for the WSL filesystem.
2. **Auth strictness:** **two-tier token model** (admin + per-agent), exactly as
   specced in §3 — per-agent tokens, `senderId`-from-token, membership-gated reads.

No open questions remain.
