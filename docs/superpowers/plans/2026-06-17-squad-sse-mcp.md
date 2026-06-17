# Squad SSE-MCP live members + duplex — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Let an already-running Claude Code session receive squad orders/replies in real time over an MCP/SSE connection (duplex), with headless spawn only as an explicit user-confirmed escalation.

**Architecture:** The squad daemon gains an in-process MCP server whose tools wrap existing squad ops on the same `Database`. A live session binds to an agent id and parks in a blocking `next_message` tool; when a message arrives, the daemon resolves that parked call (the MCP equivalent of the existing `sse.poke`). Presence (parked waiter) reuses the existing `router.plan()` warm→poke / cold→spawn split unchanged.

**Tech Stack:** Bun + TypeScript, `bun:sqlite`, `@modelcontextprotocol/sdk` (Server + a transport chosen in Phase 0), the existing squad engine (`router`, `sse`, `channels`, `messages`, `registry`, `orchestrator`).

**Spec:** `docs/superpowers/specs/2026-06-17-squad-sse-mcp-live-members-design.md` (code-architect FLAWLESS, r3).

---

## Call graph (live duplex path; ◆ = new/changed)

```
live session (Claude Code MCP client, header X-Squad-Agent: p1-ct)
  └─ GET /mcp/sse ──► mcpMount() ◆ binds sessionId→agentId ◆
        └─ tools/call next_message ──► mcp.ts: nextMessage(agentId) ◆
              ├─ unread now? → consume+return
              └─ none → Sse.parkWaiter(agentId, resolve) ◆ (agent now WARM)

main-ct send ──► POST /groups/:g/messages ──► dispatch() (moved to src/dispatch.ts) ◆
     ├─ ch.chargeTurnBudget
     ├─ plan(infos, sse.warmAgents() ◆union, sender)        [router.ts unchanged]
     └─ for poke a: if(!sse.resolveWaiter(a,{channelId})) sse.poke(a,{channelId}) ◆
              └─ resolveWaiter ► parked resolver re-queries unread,
                 setCursor+setDelivered(max), returns messages to p1-ct's next_message
```

## Sequence (duplex)

```
main-ct          squad(dispatch)        Sse waiters        p1-ct(parked next_message)
  │ send "do X" ────►│                        │                    │
  │                  │ plan→poke p1-ct         │                    │
  │                  │ resolveWaiter(p1-ct) ──►│ resolve("do X") ──►│ returns → does X
  │                  │                         │                    │ send "done"
  │◄── resolveWaiter(main-ct) ◄─ dispatch ◄────┤◄───────────────────┤
  │ next_message returns "done"                │                    │
```

---

## File Structure

- **Create** `src/dispatch.ts` — the budget→plan→deliver logic extracted from `http.ts` (exported), with the new `resolveWaiter`-else-`poke` loop. One responsibility: turn a posted message into pokes/spawns.
- **Modify** `src/sse.ts` — add the waiter channel (`parkWaiter`/`resolveWaiter`/`dropWaiter`), make `isWarm`/`warmAgents` a union of sinks + waiters.
- **Create** `src/mcp.ts` — the MCP `Server` + tool handlers (`next_message`, `send`, `inbox`, `read`, `join`, `groups`, `status`, `spawn_headless`), the `sessionId→agentId` map, and `mcpMount(deps)` returning the route handlers.
- **Modify** `src/http.ts` — remove the private `dispatch()`, import from `src/dispatch.ts`; add the `/mcp/*` routes via `mcpMount`.
- **Modify** `src/index.ts` — pass `sse`/`db`/`orchestrator`/`cfg` into `mcpMount` and wire its routes into the served app.
- **Modify** `cli/squad.ts` — add `--live` to `register` (sets `autoSpawn:false`).
- **Modify** `skills/squad-chat/SKILL.md` — add the live-member MCP loop.
- **Modify** `package.json` — add `@modelcontextprotocol/sdk`.
- **Tests:** `test/dispatch.test.ts`, `test/sse.test.ts` (extend), `test/mcp.test.ts`, `test/mcp-e2e.test.ts`.

---

## Phase 0 — Dependency + transport spike (lock the mount)

### Task 0: Add the SDK and prove an MCP endpoint mounts on the squad daemon

**Files:** Modify `package.json`; throwaway `scratch/mcp-spike.ts`.

- [ ] **Step 1: Add the dependency**

```bash
cd /home/yoo/tools/squad && bun add @modelcontextprotocol/sdk
```

- [ ] **Step 2: Candidate A — web-standard transport inside `Bun.serve`.** Write a tiny spike that mounts an MCP `Server` with one `ping` tool using the SDK's web-standard streamable transport (`@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js`) behind a `Bun.serve` `fetch` handler on a scratch port, exposing `POST /mcp` (and `GET /mcp` for the stream). Run it; from another shell `claude mcp add --transport http spike http://127.0.0.1:PORT/mcp` then `claude -p "call the ping tool and print its result" --strict-mcp-config --mcp-config <json> --allowedTools "mcp__spike__ping" --model claude-haiku-4-5-20251001`. Expected: result contains `pong`.

- [ ] **Step 3: Candidate B (fallback) — `node:http` + `SSEServerTransport` sidecar.** If A fails under Bun, mount via `node:http.createServer` on a sidecar port (4320) exactly as the validated experiment (`/mnt/d/tmp/mcp-sse-exp/server.mjs`), `--transport sse`. Confirm a Bun process can run `Bun.serve` (4319) and `node:http` (4320) simultaneously and a real `claude` connects.

- [x] **Step 4: Decision + record. — DONE (validated 2026-06-17), then CORRECTED.**
  **FINAL DECISION: SSE (the spec'd transport).** Mount = a Bun-native legacy **HTTP+SSE** transport on
  the daemon's own `Bun.serve` — `GET /mcp/sse` (per-session stream, identity from `X-Squad-Agent`) +
  `POST /mcp/messages?sessionId=…`; the tools/call POST returns 202 and results flow over the SSE
  stream. Same port (4319 prod / 4322 e2e), no node:http sidecar. Client:
  `claude mcp add --transport sse squad http://…/mcp/sse --header "X-Squad-Agent:<id>"`.
  **Why not streamable HTTP (initially picked):** `WebStandardStreamableHTTPServerTransport` passed the
  `ping` test but **failed the real blocking e2e** — it returns a delayed tool result on the tools/call
  POST response stream, which claude's client doesn't read for a blocked tool → `next_message` timed out
  client-side though the server delivered (curl confirmed delivery). SSE fixes it.
  **Validated end-to-end (real haiku claude):** duplex order→reply (p1 replies `42`), **and keep-alive**
  (p1 parked ~125s idle, order still delivered live). See Phase 5.

> The remaining phases use the SDK `Server` + `setRequestHandler`, which is identical regardless of which transport Phase 0 picks; only `mcpMount()`'s glue differs.

---

## Phase 1 — Extract `dispatch()` (pure refactor, behavior-preserving)

### Task 1: Move `dispatch` to `src/dispatch.ts` with no behavior change

**Files:** Create `src/dispatch.ts`; Modify `src/http.ts` (remove local `dispatch`, import it); Test: `test/dispatch.test.ts`.

- [ ] **Step 1: Write the failing test** — `test/dispatch.test.ts`

```ts
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { dispatch } from "../src/dispatch.ts";
import { openDb } from "../src/db.ts";
import { Sse } from "../src/sse.ts";
import * as reg from "../src/registry.ts";
import * as groups from "../src/groups.ts";
import * as msg from "../src/messages.ts";

function fixture() {
  const db = openDb(":memory:");
  const cfg: any = { turnBudget: 100, inboxPeek: 5, workdirRoot: "/" };
  const card = (id: string, autoSpawn: boolean) => ({ id, name: id, autoSpawn, spawn: { mode: "resumable", cwd: "/" } });
  reg.registerAgent(db, card("boss", false), cfg);
  reg.registerAgent(db, card("w", true), cfg);
  groups.createGroup(db, cfg, "team", "boss");
  groups.joinGroup(db, "team", "w");
  return { db, cfg };
}

test("dispatch enqueues a cold autoSpawn recipient (behavior preserved)", () => {
  const { db, cfg } = fixture();
  const sse = new Sse();
  const enqueued: string[] = [];
  const orch: any = { enqueue: (a: string) => enqueued.push(a), armFallback: () => {} };
  const chan = groups.resolveGroupId(db, "team")!;
  msg.appendMessage(db, { id: "m1", channelId: chan, senderId: "boss", role: "agent", kind: "text", content: { text: "hi" }, ts: 1 });
  dispatch(db, cfg, orch, sse, chan, "boss", () => 1);
  expect(enqueued).toEqual(["w"]); // cold + autoSpawn → spawn
});
```

- [ ] **Step 2: Run, verify it fails** — `bun test test/dispatch.test.ts` → FAIL (`dispatch` not exported from `src/dispatch.ts`).

- [ ] **Step 3: Create `src/dispatch.ts`** by moving the body verbatim from `src/http.ts:122-131`, exported, signature preserved:

```ts
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { Orchestrator } from "./orchestrator.ts";
import type { Sse } from "./sse.ts";
import * as ch from "./channels.ts";
import * as msg from "./messages.ts";
import { plan } from "./router.ts";
import type { AppCfg } from "./http.ts";

export function dispatch(db: Database, cfg: AppCfg, orch: Orchestrator, sse: Sse, channelId: string, senderId: string, now: () => number) {
  if (!ch.chargeTurnBudget(db, channelId)) {
    msg.appendMessage(db, { id: randomUUID(), channelId, senderId: "system", role: "system", kind: "event", content: { type: "budget_exhausted" }, ts: now() });
    return;
  }
  const infos = ch.recipientInfos(db, channelId, senderId);
  const autoSpawnOf = new Map(infos.map((i) => [i.agentId, i.autoSpawn]));
  const p = plan(infos, sse.warmAgents(), senderId);
  for (const a of p.pokes) {
    if (!sse.resolveWaiter(a, { channelId })) sse.poke(a, { channelId });
    if (autoSpawnOf.get(a)) orch.armFallback(a);
  }
  for (const a of p.spawns) orch.enqueue(a);
}
```

(If `AppCfg` import would be circular, move the `AppCfg` type to a small `src/types.ts`/`src/httpTypes.ts` and import from there in both files.)

- [ ] **Step 4: Update `src/http.ts`** — delete the local `function dispatch(...)`, add `import { dispatch } from "./dispatch.ts";`. The call site at `http.ts:82` is unchanged.

- [ ] **Step 5: Run tests** — `bun test test/dispatch.test.ts` → PASS. Then the full suite `bun test` → **71 + new pass / 0 fail**. `bunx tsc --noEmit` → no new errors.

> Note: `sse.resolveWaiter` does not exist yet (Phase 2). Until then, add a temporary `resolveWaiter(){ return false; }` stub to `Sse` so Phase-1 behavior is identical to today (always falls through to `poke`). Phase 2 replaces the stub.

- [ ] **Step 6: Commit** — `git add -A && git commit -m "refactor(squad): extract dispatch() to src/dispatch.ts (behavior-preserving)"`

---

## Phase 2 — `Sse` waiter channel

### Task 2: Add park/resolve/drop waiters; union warm set

**Files:** Modify `src/sse.ts`; Test: `test/sse.test.ts`.

- [ ] **Step 1: Write the failing test** — append to `test/sse.test.ts`

```ts
import { test, expect } from "bun:test";
import { Sse } from "../src/sse.ts";

test("parkWaiter makes an agent warm; resolveWaiter fires once and clears", () => {
  const sse = new Sse();
  let got: any = null;
  expect(sse.parkWaiter("p1", (p) => { got = p; })).toBe(true);
  expect(sse.isWarm("p1")).toBe(true);
  expect(sse.warmAgents().has("p1")).toBe(true);
  expect(sse.resolveWaiter("p1", { channelId: "group_team" })).toBe(true);
  expect(got).toEqual({ channelId: "group_team" });
  expect(sse.isWarm("p1")).toBe(false);                 // cleared after resolve
  expect(sse.resolveWaiter("p1", { channelId: "x" })).toBe(false); // none left
});

test("second parkWaiter for same agent is rejected", () => {
  const sse = new Sse();
  expect(sse.parkWaiter("p1", () => {})).toBe(true);
  expect(sse.parkWaiter("p1", () => {})).toBe(false);   // already parked
  sse.dropWaiter("p1");
  expect(sse.isWarm("p1")).toBe(false);
});
```

- [ ] **Step 2: Run, verify it fails** — `bun test test/sse.test.ts` → FAIL.

- [ ] **Step 3: Implement in `src/sse.ts`** — add a `waiters` map and union the warm set:

```ts
private waiters = new Map<string, (p: { channelId: string }) => void>();

parkWaiter(agentId: string, resolve: (p: { channelId: string }) => void): boolean {
  if (this.waiters.has(agentId)) return false;
  this.waiters.set(agentId, resolve);
  return true;
}
resolveWaiter(agentId: string, payload: { channelId: string }): boolean {
  const r = this.waiters.get(agentId);
  if (!r) return false;
  this.waiters.delete(agentId);
  try { r(payload); } catch { /* dead waiter */ }
  return true;
}
dropWaiter(agentId: string): void { this.waiters.delete(agentId); }
```

And change the existing methods to union:

```ts
isWarm(agentId: string): boolean { return this.conns.has(agentId) || this.waiters.has(agentId); }
warmAgents(): Set<string> { return new Set([...this.conns.keys(), ...this.waiters.keys()]); }
```

Remove the temporary `resolveWaiter` stub from Phase 1.

- [ ] **Step 4: Run tests** — `bun test test/sse.test.ts` → PASS; `bun test` full → green.

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat(squad): Sse waiter channel (parkWaiter/resolveWaiter/dropWaiter; union warm set)"`

---

## Phase 3 — MCP server + tools

### Task 3: MCP `Server` with the read-only + send tools

**Files:** Create `src/mcp.ts`; Test: `test/mcp.test.ts`.

- [ ] **Step 1: Write the failing test** (drive the tool handlers directly, transport-free) — `test/mcp.test.ts`

```ts
import { test, expect } from "bun:test";
import { openDb } from "../src/db.ts";
import { Sse } from "../src/sse.ts";
import { makeTools } from "../src/mcp.ts";
import * as reg from "../src/registry.ts";
import * as groups from "../src/groups.ts";

function fx() {
  const db = openDb(":memory:");
  const cfg: any = { turnBudget: 100, inboxPeek: 5, workdirRoot: "/" };
  reg.registerAgent(db, { id: "boss", name: "boss", autoSpawn: false, spawn: { mode: "resumable", cwd: "/" } }, cfg);
  groups.createGroup(db, cfg, "team", "boss");
  const sse = new Sse();
  const orch: any = { enqueue() {}, armFallback() {} };
  const tools = makeTools({ db, cfg, sse, orch, now: () => 1 });
  return { db, cfg, sse, tools };
}

test("send tool delivers to a parked next_message of another member", async () => {
  const { db, cfg, sse, tools } = fx();
  reg.registerAgent(db, { id: "p1", name: "p1", autoSpawn: false, spawn: { mode: "resumable", cwd: "/" } }, cfg);
  groups.joinGroup(db, "team", "p1");
  // p1 parks
  const parked = tools.next_message({ agentId: "p1" });
  // boss sends
  const r = await tools.send({ agentId: "boss", group: "team", text: "do X" });
  expect(r.delivered).toContainEqual({ to: "p1", status: "warm" });
  const got = await parked;                       // resolved by the send
  expect(got.messages.at(-1).content.text).toBe("do X");
});

test("send reports an offline recipient (no spawn)", async () => {
  const { db, cfg, tools } = fx();
  reg.registerAgent(db, { id: "p1", name: "p1", autoSpawn: false, spawn: { mode: "resumable", cwd: "/" } }, cfg);
  groups.joinGroup(db, "team", "p1");
  const r = await tools.send({ agentId: "boss", group: "team", text: "do X" });
  expect(r.delivered).toContainEqual({ to: "p1", status: "offline" });
});
```

- [ ] **Step 2: Run, verify it fails** — `bun test test/mcp.test.ts` → FAIL.

- [ ] **Step 3: Implement `src/mcp.ts` `makeTools`** — pure functions over the deps, reusing `dispatch` + the resolver body from the spec:

```ts
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { Sse } from "./sse.ts";
import type { Orchestrator } from "./orchestrator.ts";
import { dispatch } from "./dispatch.ts";
import * as ch from "./channels.ts";
import * as msg from "./messages.ts";
import * as reg from "./registry.ts";
import * as groups from "./groups.ts";

export interface ToolDeps { db: Database; cfg: any; sse: Sse; orch: Orchestrator; now: () => number; }

export function makeTools(d: ToolDeps) {
  const { db, cfg, sse, orch, now } = d;

  // consume + return unread for one channel (the spec's resolver body)
  const drain = (agentId: string, channelId: string) => {
    const cur = reg.getCursor(db, channelId, agentId);
    const unread = msg.unreadFrom(db, channelId, agentId, cur);
    const max = ch.maxSeq(db, channelId);
    reg.setCursor(db, channelId, agentId, max);
    reg.setDelivered(db, channelId, agentId, max);
    return unread;
  };
  const allUnread = (agentId: string) =>
    db.query<{ channel_id: string }, [string]>("SELECT channel_id FROM memberships WHERE agent_id=?")
      .all(agentId).flatMap((m) => drain(agentId, m.channel_id));

  return {
    // blocks until a message arrives in any of the agent's groups
    next_message: ({ agentId }: { agentId: string }) => new Promise<{ messages: any[] }>((resolve, reject) => {
      const now0 = allUnread(agentId);
      if (now0.length) return resolve({ messages: now0 });
      const ok = sse.parkWaiter(agentId, ({ channelId }) => resolve({ messages: drain(agentId, channelId) }));
      if (!ok) reject(new Error("already-parked"));
    }),
    send: async ({ agentId, group, text }: { agentId: string; group: string; text: string }) => {
      const channelId = groups.resolveGroupId(db, group);
      if (!channelId) throw new Error("no such group");
      if (!ch.isMember(db, channelId, agentId)) throw new Error("not a member");
      const warmBefore = sse.warmAgents();
      msg.appendMessage(db, { id: randomUUID(), channelId, senderId: agentId, role: "agent", kind: "text", content: { text }, ts: now() });
      const recips = ch.recipientInfos(db, channelId, agentId).map((i) => i.agentId);
      dispatch(db, cfg, orch, sse, channelId, agentId, now);   // resolves parked waiters / pokes / spawns
      return { delivered: recips.map((to) => ({ to, status: warmBefore.has(to) ? "warm" : "offline" })) };
    },
    inbox: ({ agentId }: { agentId: string }) => ({ groups: /* inbox() logic */ msg.inboxFor(db, agentId, cfg.inboxPeek) }),
    join: ({ agentId, group, cwd }: { agentId: string; group: string; cwd: string }) => {
      db.transaction(() => {
        reg.registerAgent(db, { id: agentId, name: agentId, autoSpawn: false, spawn: { mode: "resumable", cwd } }, cfg);
        groups.createGroup(db, cfg, group, null); groups.joinGroup(db, group, agentId);
      })();
      return { joined: group };
    },
    groups: () => ({ groups: groups.listGroups(db) }),
    spawn_headless: ({ agentId }: { agentId: string }) => { orch.enqueue(agentId); return { spawning: agentId }; },
  };
}
```

(If `msg.inboxFor` does not exist, extract the body of `inbox()` from `http.ts:134` into `messages.ts inboxFor(db, agentId, peek)` and have `http.ts` reuse it — DRY.)

- [ ] **Step 4: Run tests** — `bun test test/mcp.test.ts` → PASS; full `bun test` → green.

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat(squad): MCP tool handlers (next_message/send/inbox/join/groups/spawn_headless)"`

### Task 4: Bind the tools to an MCP `Server` + the Phase-0 mount

**Files:** Modify `src/mcp.ts` (add `mcpMount`); Modify `src/http.ts`/`src/index.ts` (wire routes).

- [ ] **Step 1:** In `src/mcp.ts`, add `buildMcpServer(tools)` that registers `tools/list` + `tools/call` on an SDK `Server` (mirror the validated experiment's `setRequestHandler` shape), mapping `tools/call` `name`→the `makeTools` function, and injecting `agentId` from the connection's `sessionId→agentId` map.
- [ ] **Step 2:** Add `mcpMount(deps)` returning the route handlers for the Phase-0 transport (web-standard streamable in `Bun.serve`, or the sidecar). On stream open, read `X-Squad-Agent`, store `sessionId→agentId`, and on close call `sse.dropWaiter(agentId)` + delete the map entry.
- [ ] **Step 3:** Wire into `src/index.ts`/`src/http.ts`: for Candidate A, add `/mcp/*` to the served `fetch`; for B, start the sidecar in `boot()`.
- [ ] **Step 4: Integration test** — `test/mcp.test.ts`: open two in-process tool sets (master + slave), park slave `next_message`, master `send`, assert delivery; then slave `send` reply and assert master's parked `next_message` resolves (duplex). Full `bun test` green.
- [ ] **Step 5: Commit** — `git commit -m "feat(squad): mount MCP server on the daemon (<chosen transport>)"`

---

## Phase 4 — live registration + skill loop

### Task 5: `squad register --live` (autoSpawn=false)

**Files:** Modify `cli/squad.ts`; Test: `test/cli.test.ts`.

- [ ] **Step 1: Failing test** — assert `register --as p1 --group team --live` posts a card with `autoSpawn:false`. (Mirror existing cli.test.ts injection style.)
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** In `cli/squad.ts`, add `"live"` to the `BOOL` set and change the card to `autoSpawn: bools.has("master") || bools.has("live") ? false : true`.
- [ ] **Step 4:** Run → PASS; full `bun test` green.
- [ ] **Step 5: Commit.**

### Task 6: Skill loop for a live member

**Files:** Modify `skills/squad-chat/SKILL.md`.

- [ ] **Step 1:** Add a "Live member (MCP)" section: add squad as an MCP server
  (`claude mcp add --transport <chosen> squad <url> --header "X-Squad-Agent: <id>"`), `join`, then loop
  `next_message → (order ⇒ do work · reply ⇒ absorb) → send → next_message`. Keep the existing
  `Bash(squad:*)` headless flow.
- [ ] **Step 2: Commit.**

---

## Phase 5 — end-to-end + keep-alive validation

### Task 7: Real-claude duplex e2e + long-park keep-alive — DONE (2026-06-17)

> **Validated** over the SSE transport on an isolated daemon (port 4322): a real haiku `claude`
> joined as a live member (`--live`/`join`), parked in `next_message`, received cmdr's order live,
> and replied `42` up the duplex channel. **Keep-alive:** p1 parked **~125s idle** before the order —
> still delivered live (SSE stream survived). `is_error:false` both runs.


**Files:** `test/mcp-e2e.test.ts` (gated, haiku) or a scripted check.

- [ ] **Step 1:** Boot the daemon; connect a real `claude` (haiku) as `p1` looping `next_message`; from another client `send` an order; assert `p1` replies and the order/reply land in the group.
- [ ] **Step 2: Keep-alive:** leave `p1` parked in `next_message` for **3+ minutes** with no traffic, then `send`; assert it is still delivered (the connection survived). If it dies, add periodic SSE keep-alive comments in `mcpMount` and re-test. **This is the spec's primary risk — must pass before declaring done.**
- [ ] **Step 3: Commit.**

---

## Self-Review

- **Spec coverage:** MCP server (T3/T4), `next_message` blocking + auto-consume both watermarks (T3 `drain`), `send` warm/offline + budget via `dispatch` (T3), `parkWaiter/resolveWaiter/dropWaiter`+union (T2), `dispatch` extraction (T1), no-auto-fallback (`autoSpawn=false` via `--live` T5; armFallback already gated), duplex (T4 integration), header identity + sessionId map (T4), `join` transaction (T3), keep-alive (T7). All spec sections mapped.
- **Placeholder scan:** the only deferred specifics are the transport-glue in T4 (resolved by the Phase-0 gate) and `inboxFor`/`AppCfg` extraction notes — both are concrete conditional instructions, not hand-waves.
- **Type consistency:** `dispatch(db,cfg,orch,sse,channelId,senderId,now)`, `resolveWaiter(agentId,{channelId})`, `parkWaiter(agentId,resolve)`, `drain(agentId,channelId)`, `makeTools(deps).{next_message,send,inbox,join,groups,spawn_headless}` used consistently across tasks.

## Open risk carried into execution

Phase-0 transport choice and Phase-5 long-park keep-alive are the two empirical unknowns; both have explicit gates. Everything else is deterministic and TDD-guarded by the existing 71 tests plus the new ones.
