# Squad — SSE MCP live members + duplex delivery (design)

- **Date:** 2026-06-17
- **Status:** brainstorm approved; pending code-architect review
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
| `next_message` | (new) blocks on presence | Returns immediately if the agent has unread; else **parks** until a message arrives in any of its groups, then returns it. **Auto-consumes**: advances read-cursor + delivered watermark (→ `noteAgentActivity`). |
| `send` | `POST /groups/:g/messages` | Returns delivery status incl. which recipients were warm vs **offline**. |
| `inbox` | `GET /inbox` | Non-blocking peek of unread per group. |
| `read` | `POST /cursors` (+ messages) | Explicit cursor advance (for non-blocking pulls). |
| `join` | `POST /agents` + group join | Registers a **live member**: `autoSpawn=false`. |
| `groups` / `status` | `GET /groups` / `GET /health` | Inspection. |
| `spawn_headless` | `orchestrator.enqueue` (or `squad spawn`) | **Explicit, user-confirmed** Pattern-2 escalation. Never called automatically. |

### `next_message` semantics

1. On call, compute the agent's unread (existing `inbox`/`unreadFrom` logic).
2. If unread exists → return it now (drains backlog on connect), advancing cursor/delivered.
3. If none → **park**: store the resolver keyed by agent id; the agent is now warm.
4. When a message later arrives for the agent, the dispatch path **resolves the parked call** with
   the new unread (replaces `sse.poke`).
5. **Keep-alive:** while parked, the SSE stream emits periodic comments/pings so the connection is
   not dropped by idle timeouts during long parks (**risk to validate — see Risks**).

### Wiring onto the existing engine (reuse, don't reinvent)

- `Sse` (`src/sse.ts`): generalize so a "subscriber" can be an MCP `next_message` waiter. "warm" =
  has a parked `next_message` (or an open MCP session). `Sse.warmAgents()` feeds `router.plan()`
  unchanged.
- `router.ts plan()`: **unchanged** — WARM→poke, COLD+autoSpawn→spawn. For live members
  (`autoSpawn=false`) a cold recipient yields neither (message waits), which the `send` result
  surfaces as "offline".
- `dispatch()` (`src/http.ts`): the `poke` branch resolves the parked `next_message` (delivering the
  unread) instead of writing a raw SSE event. The `armFallback` call is **removed for live members**
  (no auto headless).
- `orchestrator`: untouched except that `spawn_headless` is the only entry to it for Pattern 1; the
  automatic `enqueue` on cold autoSpawn remains for genuine Pattern-2 agents.

### Registration & the no-auto-fallback / offline→ask flow

- A live member is registered `autoSpawn=false` (new `--live` on `squad register`, and the
  `/squad` skill uses it / the `join` MCP tool sets it).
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
warm and parked receive it. The `/squad` skill loop for any live member:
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
4. **One parked call per agent** — define behavior if `next_message` is called while one is already
   parked for that agent (reject second, or replace). Default: one active waiter per agent id.
5. **Scope/sequencing:** sizable engine feature; its own plan. Sits on top of the (unmerged)
   `feat/squad-rename-plugin` branch since it needs the `squad` names.
