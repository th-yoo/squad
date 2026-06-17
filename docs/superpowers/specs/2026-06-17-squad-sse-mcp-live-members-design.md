# Squad — SSE MCP live members + duplex delivery (design)

- **Date:** 2026-06-17
- **Status:** brainstorm approved; **code-architect review FLAWLESS (r3)** after r1+r2 incorporation (B1–B7, N1–N7, B5/Sse-interface, N-a–N-d). Ready for the implementation plan.
- **Builds on:** the squad engine (channels/messages/cursors/registry/router/orchestrator) and the
  rename in `2026-06-16-squad-rename-and-plugin-design.md`.

## Summary

Make squad deliver messages **into an already-running Claude Code session** in real time, the way
it was originally intended. The squad daemon gains an **MCP server over SSE** (alongside the existing
REST API). A live session connects as an MCP client bound to an agent id, and parks in a **blocking
`next_message` tool** that returns the moment a message arrives in one of its groups. A group is a
**duplex channel**: a master's order flows down to the slave and the slave's response flows back up
to the master, each delivered live to whichever side is parked. No headless duplicate is spawned for
a connected member; headless workers (Pattern 2) become an explicit, user-confirmed escalation.

## Motivation

Today two ways an agent comes to exist are conflated:

- **Pattern 1 — live member:** an existing session enters the `/squad` skill, runs `squad register`
  + joins. It is already a live process.
- **Pattern 2 — headless worker:** the master/orchestrator spawns a fresh `claude -p`.

Both currently funnel through `squad register`, which sets `autoSpawn: master ? false : true`
(`cli/squad.ts`). So a Pattern-1 join is recorded `autoSpawn=true` and holds **no live connection**,
so when the master sends, the daemon can't tell it's already alive and **spawns a headless duplicate**
(observed: live `claude -r p1-ct` pid 5893 + daemon spawn pid 132309, both claiming `p1-ct`). The db
only ever stores the daemon's *own* spawned session id (`orchestrator.ts:171`); there is no bridge to
a hand-opened session, and forcing one would mean two processes resuming one session (conflict).

The fix is **presence**, which the engine already half-implements: `router.ts plan()` routes WARM
recipients to a poke and only COLD `autoSpawn` recipients to a spawn. The missing piece is a way for
a live session to *be* warm and *receive* the message — which the empirical experiment (below) shows
MCP-over-SSE provides cleanly.

## Validating experiment (already run)

A minimal SSE MCP server exposing a **blocking** `wait_for_order` tool was connected to a headless
`claude` (haiku). The session: opened `GET /sse` → MCP `initialize`/`tools/list` → called
`wait_for_order` (parked, holding the stream). An order injected mid-block was returned by the tool
and the session **acted on it** (`result: "ORDER RECEIVED: report status of sector 7"`,
`is_error:false`, `duration_api_ms≈7223`). Conclusion: **real-time server→session delivery over a
blocking MCP tool works**; the long wall-time was one-shot `claude -p` teardown, irrelevant to a
persistent session. This is exactly "recipient notified by SSE from the SSE MCP."

## Goals

1. A live session receives orders/responses in real time over an MCP/SSE connection — no headless
   duplicate while connected.
2. Duplex: master→slave orders and slave→master responses both delivered live.
3. Headless (Pattern 2) is never automatic — only a user-confirmed escalation when a recipient is
   offline.
4. Reuse the existing warm/poke/router/cursor machinery; keep the REST + `Bash(squad:*)` path intact.

## Non-goals

- Waking a *truly idle* (not-in-a-tool-call) session via bare notifications — designed around by the
  blocking-`next_message` loop, so never needed.
- Replacing the headless worker path; it stays for explicit escalation.
- Multi-host / remote transport. Localhost only, port 4319.

## Architecture

The daemon serves an **MCP-over-SSE** interface on the existing port, in addition to REST:

- `GET /mcp/sse` — opens the MCP SSE stream; emits the `endpoint` event, then JSON-RPC.
- `POST /mcp/messages?sessionId=…` — client→server JSON-RPC.

The identity of the connection is supplied by the **`X-Squad-Agent` header** on the MCP connection
(`claude mcp add --transport sse squad http://127.0.0.1:4319/mcp/sse --header "X-Squad-Agent: p1-ct"`).
The daemon binds that SSE connection to the agent id. **Presence = an active MCP connection for that
agent** (it replaces / generalizes the current `Sse.warmAgents()` set).

The MCP server is a thin adapter over existing modules — every tool maps to an existing operation on
the same `Database`; no business logic is duplicated.

### MCP tools

| Tool | Maps to | Notes |
|---|---|---|
| `next_message` | (new) blocks on presence | Returns immediately if the agent has unread; else **parks** until a message arrives in any of its groups, then returns it. **Auto-consumes**: advances **both** `setCursor` *and* `setDelivered` to `maxSeq` for the delivered channel (`registry.ts:78,80`). **One active waiter per agent** — a second concurrent call returns `{error:"already-parked"}`. |
| `send` | shared `dispatch()` (see B6 refactor) | Charges turn budget first (`ch.chargeTurnBudget`, `http.ts:123`); the tool result reports one of: **budget_exhausted** (no recipients notified), or per-recipient **warm** (its parked `next_message` was resolved) vs **offline**. |
| `inbox` | `inbox()` logic (`http.ts:134`) | Non-blocking peek of unread per group; uses the **cursor** watermark (not `delivered`). |
| `read` | `POST /cursors` logic | Explicit cursor advance for non-blocking pulls. |
| `join` | `registerAgent` + `joinGroup` | Registers a **live member** `autoSpawn=false`. Must supply `spawn.cwd` = the session's cwd (required by `validateAgentCard`, `types.ts:57`). Idempotent re-register (`registry.ts:17` `ON CONFLICT DO UPDATE`). The two ops wrap in **one SQLite transaction** for atomicity (N-b). |
| `groups` / `status` | `GET /groups` / `GET /health` | Inspection. |
| `spawn_headless` | `orchestrator.enqueue` | **Explicit, user-confirmed** Pattern-2 escalation. Never called automatically. |

### `next_message` semantics

1. On call, compute the agent's unread (existing `inbox`/`unreadFrom` logic).
2. If unread exists → return it now (drains backlog on connect), advancing **both** `setCursor`
   and `setDelivered` to `maxSeq` for each delivered channel.
3. If none → **park**: store the resolver keyed by agent id (`Sse.parkWaiter`); the agent is now warm.
   A second `next_message` while one is parked returns `{error:"already-parked"}`.
4. When a message later arrives, `dispatch()` calls `Sse.resolveWaiter(agentId, {channelId})` (the MCP
   equivalent of `sse.poke`). The **parked resolver** then re-queries unread, advances **both**
   cursors (step 2), and returns the messages to the MCP tool — `dispatch()` itself does no per-agent
   message/cursor work.
5. **Disconnect cleanup:** if the SSE stream closes while parked, the resolver is discarded and the
   agent is removed from the warm set (else it appears warm forever and `plan()` would keep poking a
   dead waiter). Mirrors `sseResponse`'s `cancel(){ off() }` (`http.ts:157`).
6. **Keep-alive:** while parked, the SSE stream emits periodic comments/pings so the connection is
   not dropped by network/proxy idle timeouts during long parks. (Bun's own `idleTimeout:0` is
   already set, `index.ts:38`, so this is a network-level, not Bun-level, concern — **validate**.)

### Wiring onto the existing engine (reuse, don't reinvent)

- **`Sse` (`src/sse.ts`) gains a waiter channel** alongside its existing sink subscriptions. Full
  interface after the change:
  ```ts
  class Sse {
    subscribe(agentId, sink): () => void                 // legacy /events (unchanged)
    poke(agentId, payload: {channelId}): void            // legacy SSE event (unchanged)
    parkWaiter(agentId, resolve: (p:{channelId:string}) => void): boolean  // false if already parked
    resolveWaiter(agentId, payload: {channelId:string}): boolean           // false if none parked
    dropWaiter(agentId): void                            // cleanup on disconnect
    isWarm(agentId): boolean                             // sink OR waiter present
    warmAgents(): Set<string>                            // union: sink-subscribers ∪ parked waiters
  }
  ```
  `warmAgents()` returning the **union** lets `router.plan()` see MCP-connected agents as warm with
  **no signature change**. `parkWaiter` returns false if a waiter already exists → `next_message`
  returns `already-parked`.
- **Payload is just `{channelId}` (chosen design):** `resolveWaiter` carries the **same minimal
  payload as the legacy `poke`** — only the channel id. The message content is **recomputed by the
  parked `next_message` resolver itself**, which then advances the cursors. This keeps `dispatch()`
  free of any per-agent message/cursor work (clean separation; resolves second-round B5). The
  resolver body:
  ```
  const cur = reg.getCursor(db, channelId, agentId);
  const unread = msg.unreadFrom(db, channelId, agentId, cur);   // real messages
  const max = ch.maxSeq(db, channelId);
  reg.setCursor(db, channelId, agentId, max);
  reg.setDelivered(db, channelId, agentId, max);                // both watermarks (B4)
  resolveMcpTool(unread);
  ```
- **`router.ts plan()`: unchanged** (verified pure-functional, `router.ts:11`) — WARM→poke,
  COLD+autoSpawn→spawn. For a live member (`autoSpawn=false`) a cold recipient yields neither (the
  message waits), surfaced by the `send` result as "offline".
- **`dispatch()` extracted/exported (B6):** today `function dispatch()` is module-private
  (`http.ts:122`). Move it to `src/dispatch.ts` (exported) — keeping its exact signature
  `(db, cfg, orch, sse, channelId, senderId, now)` so the 71 tests still pass and the MCP `send`
  tool reuses the *same* logic (budget → plan → deliver) instead of duplicating business logic. Its
  poke loop becomes: `if (!sse.resolveWaiter(a, {channelId})) sse.poke(a, {channelId});` — i.e.
  resolve a parked waiter if present, else fall through to the legacy SSE event. **No per-agent unread
  query lives in `dispatch()`** (the resolver does it), so the function stays state-free. Verified no
  circular imports: `dispatch.ts` would import `channels`/`messages`/`router`/`registry`/`orchestrator`/`sse`,
  none of which import `http.ts`.
- **`armFallback` (accurate, per B1/B2):** the existing guard
  `if (autoSpawnOf.get(a)) orch.armFallback(a)` (`http.ts:130`) already fires *only* for
  `autoSpawn=true`. Live members are `autoSpawn=false`, so **no change and no fallback** for them —
  there is nothing to "remove". The new `resolveWaiter` path must likewise not arm a fallback.
  **Edge case:** an agent that is *both* `autoSpawn=true` and MCP-connected would be poked *and*
  fallback-armed → a duplicate spawn after `pokeFallbackMs`. Prevented by the rule **live members
  register `autoSpawn=false`** (a Pattern-2 headless worker never also holds a live `next_message`).
- **`orchestrator`: untouched.** `spawn_headless` is the only Pattern-1 entry; automatic `enqueue` on
  cold `autoSpawn` remains for genuine Pattern-2 agents. `noteAgentActivity` is *not* part of the live
  path (it only cancels fallback timers, which live members never arm).
- **MCP session→identity map (N7):** identity arrives as `X-Squad-Agent` on `GET /mcp/sse`
  (`resolveAgent` does a case-insensitive `headers.get("x-squad-agent")` + `.trim()`, `auth.ts:6`;
  the value is normalized to lowercase downstream by `normalizeId`). The SSE transport assigns a
  `sessionId`; later `POST /mcp/messages?sessionId=…` carry only that id. The adapter keeps a
  `sessionId → agentId` map, populated when the stream opens, cleared on close.

### Registration & the no-auto-fallback / offline→ask flow

- A live member is registered `autoSpawn=false` (new `--live` on `squad register`, and the
  `/squad` skill uses it / the `join` MCP tool sets it). It still supplies a valid `spawn.cwd`
  (the session's cwd) to satisfy `validateAgentCard` (`types.ts:57`) — used only if the user later
  escalates to `spawn_headless`.
- When `send` has a recipient who is **not warm**, the daemon does **not** spawn. `send` returns,
  per offline recipient: *"`<id>` is OFFLINE — no live session. To run it headless, confirm
  `spawn_headless(group, as=<id>)`."* The order stays in the recipient's inbox for whenever its live
  session reconnects and drains via `next_message`.
- A headless worker starts **only** on an explicit `spawn_headless` call (user-confirmed). (Possible
  future upgrade: MCP **elicitation** to pop a yes/no to the master's session; Claude Code support
  unverified, so default to the text-result form.)

## Duplex data flow

```
main-ct (live, parked next_message)     squad SSE-MCP     p1-ct (live, parked next_message)
   │ send "p1-ct: do X" ───────────────────►│                      │
   │                                         │─ resolve p1-ct.next_message("do X") ─►│
   │                                         │                      │ …does X…
   │                                         │◄──── send "done: <result>" ──────────┤
   │◄─ resolve main-ct.next_message("done") ─│                      │
   │ (sees response live)                    │                      │
   └─ loops next_message ────────────────────┘   both loop ─────────┘
```

`send` does not distinguish order vs reply — it is just a message in the group; whichever members are
warm and parked receive it. **Addressing is by group membership, not a to-field** — the `"p1-ct: …"`
text in the diagram is illustrative content, not routing syntax (`recipientInfos` excludes only the
sender, `channels.ts:70`). The `/squad` skill loop for any live member:
`next_message → (order ⇒ do work · reply ⇒ absorb) → send → next_message`.

## Skill / client changes

- `/squad` skill (`skills/squad-chat/SKILL.md`): add the live-member loop (connect via MCP, `join`,
  loop `next_message`). Keep the existing `Bash(squad:*)` flow for headless workers.
- Provide the MCP add command in the plugin docs.

## Testing

- **Unit:** `next_message` returns-immediately-when-unread vs parks-when-empty; park resolves on a
  new message; auto-consume advances cursor + delivered; `send` reports offline recipients; no
  `armFallback`/spawn for `autoSpawn=false` cold recipients.
- **Integration (in-process MCP):** two in-process agents (master + slave) over the MCP adapter;
  assert the duplex order→response round-trip delivers live and advances cursors.
- **E2E (real claude, gated/haiku):** extend the validating experiment — a real session loops
  `next_message`, receives an order, replies; the master sees the reply. Confirm a **long park
  (minutes)** survives (keep-alive).
- Existing 71 tests stay green; the MCP adapter is additive.

## Risks / open questions

1. **Long-park keep-alive (primary):** the experiment parked ~8s. A live member parks for minutes.
   Must confirm Claude Code's MCP SSE client + the server keep the stream open across a long
   tool call (periodic SSE pings). Validate empirically before depending on it.
2. **Transport choice:** legacy HTTP+SSE (validated) vs newer Streamable HTTP. Start with SSE (per
   intent + proven); note Streamable HTTP as a later option.
3. **Identity via header:** relies on `claude mcp add --header`. Confirmed flag exists; verify the
   header reaches the SSE GET on the server.
4. **One parked call per agent** — *resolved in design:* a second concurrent `next_message` returns
   `already-parked`, and the resolver is dropped on SSE disconnect (`Sse.dropWaiter`) so a dead waiter
   never leaves an agent falsely warm. (See `next_message` semantics 3 & 5.)
5. **`dispatch()` extraction** — moving the private `dispatch()` (`http.ts:122`) into a shared
   exported module is a prerequisite refactor; it must keep the existing REST behavior identical
   (the 71 tests guard it).
6. **Scope/sequencing:** sizable engine feature; its own plan. The current branch is
   **`feat/squad-sse-mcp`, branched off `feat/squad-rename-plugin`**, so the `squad` rename is already
   present in this tree. Remaining dependency: `feat/squad-rename-plugin` is still unmerged to `main`,
   so this branch should land after (or carry) that merge.
