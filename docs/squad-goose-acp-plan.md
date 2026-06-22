# Plan: goose-serve (ACP) delivery adapter for squad

> Save target on approval: `docs/squad-goose-acp-plan.md`.
> Hardened over 3 `code-architect` reviews (GO verdict), then restructured for **clean decoupling** from
> the existing claude/tmux delivery path (the live whirick room runs through it — keep it untouched).

## Context

Squad delivers by injecting into a member's tmux pane (`tmux send-keys`), gated by a readiness check —
a dead end for goose (its many TUI states garble bracketed-paste). Option 1 (shipped, `626e705`, plugin
0.11.0) made `kind=goose` pull-only — honest, but no wake. **Real fix:** deliver over `goose serve`
(ACP HTTP, `:3284`); `session/prompt` delivers text AND runs a turn (push+wake), every state, no scraping.
goose's `developer` shell replies via `squad msg send`; squad never reads goose's output (no SSE needed).

## Verified ACP wire protocol (goose 1.38.0; sourced)

POST `/acp` (JSON-RPC 2.0). Health `GET /health`. Auth only if `GOOSE_SERVER__SECRET_KEY` → `X-Secret-Key`.
1. `initialize` → resp header **`Acp-Connection-Id`**.
2. (hdr conn-id) `session/new {cwd, meta:{enabledExtensions:[{name:"developer",type:"platform"}]}}` → header
   **`Acp-Session-Id`** + body `sessionId`.
3. per delivery: (both `Acp-*` hdrs) `session/prompt {sessionId, prompt:[{type:"text",text}]}` → immediate
   `{result:{stopReason}}`; the turn (incl. shell) runs server-side.

## Decoupling principle (the design's spine)

**All ACP code lives in a new `src/acp.ts`. The existing claude/tmux delivery stays byte-for-byte.**
`deliverRoom` is modified in exactly three minimal ways: (a) a one-line peel-off at the very top of the
member loop that routes `goose-acp` to `acpDeliverMember` and `continue`s; (b) an additive `fetchImpl=fetch`
param threaded to that call; (c) the same on `flushAll`. Nothing else in `deliverRoom` changes — the pane
guard, `isCalibrated` skip, `mk`/`Injector`, the ready/busy deadline gate, `markPaneOffline`, and the
watermark advance are all untouched. (This supersedes the earlier `isPushable`/guard-split approach, which
touched shared lines — peeling ACP off first makes both unnecessary.)

## Types & schema (additive)
- `src/types.ts`: `MemberKind = "claude" | "goose" | "goose-acp"`.
- `src/http.ts:29` `room.join` Zod: add `"goose-acp"` to the enum **and** `endpoint: z.string().url().optional()`
  (handler enforces endpoint required iff kind==='goose-acp', else clean RPC error).
- `src/db.ts`: idempotent `ALTER TABLE memberships ADD COLUMN` ×3 — `endpoint`,`connection_id`,`session_id`
  (TEXT, NULL for pane members), same try/catch pattern as `kind`.
- `src/channels.ts`: `RecipientInfo` gains `endpoint|connId|sessionId: string|null`; `recipientInfos` SELECTs them.
  Add `setMembershipAcp(db, channelId, agentId, endpoint, connId, sessionId)` (kind='goose-acp', online) —
  `setMembershipPane` untouched. Add `markMemberOffline(db, channelId, agentId)` (WHERE channel_id=? AND agent_id=?),
  since `markPaneOffline(pane=NULL)` is a no-op.

## `src/deliver.ts` — minimal, isolated touch
```
import { acpDeliverMember } from "./acp.ts";

export function deliverRoom(db, channelId, senderId, mk=defaultMk, now=Date.now, fetchImpl=fetch):
  const top=maxSeq(channelId); if(!top) return
  const room=groupNameOf(db,channelId)
  for (const m of recipientInfos(db, channelId, senderId)) {
    if (m.kind === "goose-acp") { acpDeliverMember(db, channelId, m, top, room, fetchImpl); continue }  // ← ONLY new line
    // ===================== everything below is byte-for-byte today's code =====================
    if (m.status !== "online" || !m.pane) continue
    const d=getDelivered(...); if(d>=top) continue
    if (!isCalibrated(m.kind)) { setDelivered(top); continue }   // pull-only goose + unknown — UNCHANGED
    const visible=unreadFrom(...); if(!visible.length){ setDelivered(top); continue }
    const inj=mk(m.socket,m.pane,m.kind); if(!inj.alive()){ markPaneOffline(db,m.pane); continue }
    if(!inj.ready() && (now()-visible[0].ts) <= (inj.busy()?BUSY_DEADLINE_MS:DEADLINE_MS)) continue
    const feed=visible.slice(0,FEED_CAP); inj.inject(fmt(room,feed,m.agentId)); setDelivered(...)
  }

export function flushAll(db, mk=defaultMk, now=Date.now, fetchImpl=fetch):  // +fetchImpl, threaded to deliverRoom
  for (const {id} of channels) deliverRoom(db, id, "", mk, now, fetchImpl)
```
`MkInjector`, `Injector`, `tmuxInjector`, `isCalibrated`, GATE — all untouched. ACP never goes through `mk`.

## `src/acp.ts` — new, self-contained module
```
const inFlightAcp = new Set<string>()                                   // module scope (persists across calls)

// peeled off by deliverRoom; duplicates ~4 lines of watermark scaffolding ON PURPOSE to keep deliver.ts pristine
export function acpDeliverMember(db, channelId, m, top, room, fetchImpl): void {
  if (m.status !== "online") return
  const d=getDelivered(db,channelId,m.agentId); if(d>=top) return
  const visible=unreadFrom(db,channelId,m.agentId,d); if(!visible.length){ setDelivered(db,channelId,m.agentId,top); return }
  const key=`${channelId}:${m.agentId}`; if(inFlightAcp.has(key)) return
  const feed=visible.slice(0,FEED_CAP)
  inFlightAcp.add(key)                                                  // sync, before any await → flush-safe (JS single-thread)
  void deliverAcp(db, channelId, m, fmt(room,feed,m.agentId), feed, top, key, fetchImpl)   // fire, no await
}

async function deliverAcp(db, channelId, m, text, feed, top, key, fetchImpl): Promise<void> {  // returns Promise → tests await
  try {
    let ok = await acpPrompt(m.endpoint, m.connId, m.sessionId, text, fetchImpl)   // POST session/prompt; ok=2xx
    if (!ok) {                                                                      // stale conn (e.g. daemon restart)
      const ids = await acpHandshake(m.endpoint, fetchImpl)                         //   re-init: initialize + session/new
      if (ids) { setMembershipAcp(db,channelId,m.agentId,m.endpoint,ids.connId,ids.sessionId)
                 ok = await acpPrompt(m.endpoint, ids.connId, ids.sessionId, text, fetchImpl) }  // retry once
    }
    if (ok) setDelivered(db,channelId,m.agentId, feed[feed.length-1].seq)           // advance only on success
    else    markMemberOffline(db,channelId,m.agentId)                               // don't strand silently
  } finally { inFlightAcp.delete(key) }                                             // runs even on throw
}
// acpPrompt / acpHandshake: fetch POST /acp with the Acp-* headers + optional X-Secret-Key, AbortSignal.timeout(...).
// No spawnSync, no event-loop block. fetchImpl defaults to globalThis.fetch; injectable for tests (mirrors `mk`).
```
`acp.ts` imports `getDelivered`/`setDelivered` (registry), `unreadFrom` (messages), `fmt` (export it from deliver.ts
or move to a shared spot), `setMembershipAcp`/`markMemberOffline` (channels). `deliver.ts`'s only dependency on
`acp.ts` is the single `acpDeliverMember` import. Clean one-way edge.

## Join / launch (additive)
- `room.join` handler: on `kind="goose-acp"`, run `initialize`+`session/new` with `AbortSignal.timeout(5000)` →
  failure ⇒ clean RPC error `"goose serve not reachable at <url>"`; success ⇒ `setMembershipAcp(...)` + onboarding
  `session/prompt` prelude. (Existing `pane: z.string().nullable().optional()` already allows the pane-less case.)
- `cli/squad.ts`: `squad goose <name> <room> --serve <baseURL>` (operator runs `goose serve --with-builtin developer`;
  squad launches nothing). For ACP do NOT write the pull-only `.goosehints` — onboard via the prelude: member id,
  room, "you receive by PUSH (don't poll)", reply `squad msg send <room> "…" --as <id>`.
- **Identity (explicit risk):** `me()` (`cli/squad.ts:61`) honors `--as` then `SQUAD_AGENT_ID` then pane (confirmed).
  Prefer `SQUAD_AGENT_ID=<id>` via `session/new` `meta` env **IF goose supports it (UNVERIFIED — verify live)**; else
  the prelude instructs goose to `export SQUAD_AGENT_ID=<id>` first AND rely on `--as <id>` per send as fallback.
- `src/config.ts`: read the secret env name (same pattern as `GOOSE_BIN`).

## Accepted edges (MVP)
- Concurrent re-init vs a re-`join`: last SQLite write wins; one failed retry, next flush recovers.
- FEED_CAP batch retry re-sends the whole batch (idempotent for an LLM; dup history).
- `flushAll` (1.5s) is the PRIMARY retry for ACP network failures (watermark un-advanced on failure → re-fires once `inFlight` clears).

## Build order
1. `types.ts` kind; `db.ts` ALTER ×3; `channels.ts` `RecipientInfo`+`recipientInfos`+`setMembershipAcp`+`markMemberOffline`.
   **No `deliver.ts`/`MkInjector` change yet.** `bun test`+`tsc` green.
2. New `src/acp.ts` (`acpDeliverMember`/`deliverAcp`/`acpPrompt`/`acpHandshake`, module `inFlightAcp`, injected `fetchImpl`).
   Add the single peel-off line + `fetchImpl` param to `deliver.ts`/`flushAll`. Unit tests with a fake `fetch`:
   2xx advances watermark (await the returned promise), failure→reinit→retry→offline, in-flight prevents double-fire.
   **Assert the claude/tmux tests are byte-for-byte unchanged.**
3. `room.join` Zod (kind+endpoint) + timed handshake + onboarding prelude; `squad goose --serve`; config secret.
4. Live validation; then optionally retire pane-`goose`.

## Verification (local — goose 1.38.0 installed)
1. `bun test` + `bunx tsc --noEmit` green; existing 111 tests pass; **claude delivery code path diff = one import + one
   loop-top line + one param** (review the `deliver.ts` diff to confirm the claude body is otherwise untouched).
2. Event-loop non-block: a claude `msg.send` in a room with a mid-turn `goose-acp` member returns promptly.
3. Async watermark: await `deliverAcp`'s promise, assert `getDelivered` advances only on 2xx.
4. Live, **isolated** `SQUAD_HOME`/port (never real `~/.squad`): `goose serve --with-builtin developer`;
   `squad goose gb room1 --serve http://127.0.0.1:3284`; claude→goose runs a turn + replies (both directions),
   incl. mid-tool-state and a 2nd message mid-turn (queued cleanly).
5. Restart recovery: restart the daemon, send again → `deliverAcp` re-inits the stale connId and delivers.
6. Cleanup by `~/.squad/server.pid` only — **never `pkill -f 'cli/squad.ts serve'`** (it killed the live whirick daemon).

## Out of scope / follow-ups
- SSE consumption; per-message (vs per-batch) ACP send; daemon auto-launching `goose serve`; verifying `session/new meta`
  env injection for identity.
