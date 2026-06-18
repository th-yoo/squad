# Plan: squad → pure coordination bus (drop headless/auto-spawn; account-wide MCP + named live members)

## Context

Across this session squad converged on a clearer identity. Its unique value is **persistent, named,
watchable, networked, recursive 1-vs-N coordination** between standing Claude sessions over a shared
daemon. Its **headless one-time-worker** path is redundant with Claude Code's native subagents (the
Task tool) and is squad's heaviest, most locality-bound machinery (process spawning). Decision: make
the daemon a **pure coordination bus + room/member registry that never launches a process.** Every
agent is then either **your own live session** (account-wide squad MCP, named via `-n`/`/rename`,
opened manually) or a **native subagent** (one-time). 

Identity scheme by type (user-decided):

| Type | id | session | resume |
|---|---|---|---|
| user-spawned live member | the **context name** (`-n <name>`) | named context | manual (re-open the named context) |
| one-time worker | — | — | use a **native subagent**, not squad |

Verified facts this thread relied on: Claude Code expands `${SQUAD_AGENT_ID}` in MCP headers
(account-wide dynamic identity works); a bare `--resume <name>` always opens the picker (only
`--resume <uuid>` is deterministic — moot now, no auto-resume); a running session **cannot** add an
MCP server live (so the squad MCP must be present at launch → account-wide install).

**Two phases.** Phase A is **purely additive** — it delivers the manual named-member workflow and
removes nothing, so it can land and be lived-in immediately. Phase B is the **removal** of the now-unused
spawn + launch machinery, gated on Phase A being validated in real use (so we don't delete built code
prematurely).

---

## Phase A — additive: the account-wide named live-member workflow

**A1. Soften empty MCP identity** (`src/mcp.ts:187-196`). Today `GET /mcp/sse` with no
`X-Squad-Agent` returns **401** → with an account-wide server, every *normal* (non-squad) session
marks "squad failed". Change: when `raw` is empty, **still open the SSE stream** (200) as an
**anonymous** session (`agentId = ""`) so the server shows connected-but-idle. Precise handling
(addresses review blockers #1–3):
- **Do NOT call `normalizeId("")`** — it throws (`ID_RE = /^[a-z0-9_-]+$/` rejects empty). Use
  `const agentId = raw ? normalizeId(raw) : "";` and proceed to build the transport/stream with `""`.
  `dropWaiter("", sessionId)` on disconnect is a safe no-op.
- In `makeTools`, the identity tools **`join`, `send`, `next_message`, `inbox`** must, when
  `agentId === ""`, **return a resolved error value** `{ error: "no SQUAD_AGENT_ID — this session isn't
  a squad member" }` — **resolve, never throw/reject** (a rejection trips Claude Code's tool-failed
  retry; and `next_message` must NOT fall through to `parkWaiter("")`, which would hang forever). Only
  read-only **`groups`** stays callable anonymously.
- MCP `initialize` carries no identity, so it still succeeds → Claude Code sees the server **connected**
  (not failed); the tools are present but inert until `SQUAD_AGENT_ID` is set. That's the goal.

**A1b. `join` + `workdirRoot` footgun** (review blocker #5). `join` → `registerAgent` →
`validateAgentCard` checks `spawn.cwd` against `cfg.workdirRoot` (default `/` → any abs path passes,
so the default is fine). But `sq` opens a member in an arbitrary cwd; if a daemon ever sets a tighter
`SQUAD_WORKDIR_ROOT`, `join` silently fails. Since spawn is removed in Phase B, the cwd is vestigial
for live members → **Phase B: drop the cwd/workdirRoot check from the `join` path** (and document it
in `/squad:join` meanwhile).

**A2. Account-wide MCP install — new `squad mcp` noun** (`cli/squad.ts`).
`squad mcp install` / `squad mcp uninstall` idempotently edit `~/.claude.json`'s `mcpServers`:
```jsonc
"squad": { "type": "sse", "url": "<serverUrl>/mcp/sse",
           "headers": { "X-Squad-Agent": "${SQUAD_AGENT_ID}" } }
```
(Explicit subcommand, not the SessionStart hook — the hook auto-editing the user's main config every
launch is too invasive.) Read-modify-write JSON in TS (no `jq` dep). `/squad:mcp` slash command wraps it.

**A3. `/squad:join <room>` skill** (`commands/join.md` + reuse the squad-chat live-member section).
In a session that already has the squad MCP (account-wide), it instructs: call the `join` tool with
`<room>`, then loop the blocking `next_message` (order → do work → `send` → next_message). For a
sub-master it also creates/owns its sub-room. This is the one in-session command your manual flow needs.

**A4. `sq` shell function — documented + `squad shell-init`.**
`squad shell-init` prints the function for the user's `~/.bashrc`:
```sh
sq() { SQUAD_AGENT_ID="$1" claude -n "$1" "${@:2}"; }   # sq p1-ct   (name → identity + display name)
```
Document in `docs/usage*.md`: open a member = `sq p1-ct` (or `sq p1-ct -r p1-ct` to pick a prior
context from the picker), then `/squad:join whirick`.

**A5. Docs** — rewrite `docs/usage-tmux.md` step flow to the manual model: `squad mcp install` once →
per member open a tmux window, `sq <name>`, `/squad:join <room>`; order with `squad msg send`.

**A1 needs a daemon restart** (it's a `src/mcp.ts` change) — review blocker #4. Phase A order:
merge A1 → **restart the daemon** (`kill $(cat ~/.squad/server.pid); cd /home/yoo/tools/squad &&
setsid bash -c 'exec bun cli/squad.ts serve' >/mnt/d/tmp/squadd.log 2>&1 </dev/null &`) → then
`squad mcp install` and open sessions. (A2/A3/A4 are CLI/docs/shell — no further restart.) Until the
restart, normal sessions still get the 401; don't `mcp install` before restarting.

Phase A verification (live): after the restart, a normal `claude` session shows the squad server
**connected, not failed** (A1); `sq cmd` then `/squad:join drill` joins + parks; a
`squad msg send drill "..."` is delivered to it live; duplex reply works. A second `sq w1` slave +
`/squad:join` → recursive order/reply. No process is launched by squad. (If the daemon is down, the
account-wide server simply shows **disconnected** and the tools are absent — review #18, expected.)

---

## Phase B — subtractive: remove the spawn + launch machinery (gated on A)

The live path is independent of spawn (`dispatch.ts` touches the orchestrator only at lines **26**
`armFallback` and **28** `enqueue`, both autoSpawn-gated; live delivery is the `resolveWaiter`/`poke`
loop at 24-25). Remove the rest.

**[DELETE ENTIRELY]**
- `src/spawnWorker.ts` (only importer: `src/index.ts`).
- `src/orchestrator.ts` (whole class — every method is spawn/auto-spawn: enqueue/armFallback/
  noteAgentActivity/forget/idle/reconcile/spawnOne/pump).
- `spawn_runs` table + its two indexes (`src/db.ts`); `src/retention.ts` spawn_runs prune.
- spawn-only `registry.ts` fns: `resetToken`, `getSessionId`, `setSessionId`, `setSpawnDisabled`.
- `src/config.ts` spawn fields: `maxConcurrentSlaves`, `pokeFallbackMs`, `spawnRetries`,
  `spawnTimeoutMs`, `claudeBin`, `permissionMode`.
- `cli/squad.ts` launch surface: `up`/`down` + `briefText`/`briefLive`/`briefMaster` +
  `ensureAgentConfig`/`agentClaudeJson`/`attachScript`/`ensureSession` + `UpReq`/`DownReq` + the
  `import.meta.main` up/down drivers. (Squad no longer launches anything; `sq` + `/squad:join` replace it.)
- `commands/up.md` + `commands/down.md` (slash commands are auto-discovered from `commands/*.md`, so
  deleting the files removes `/squad:up|down` — no manifest enumeration to edit; A3 adds `commands/join.md`). [#11]
- mcp `spawn_headless` tool (def + schema + case).
- tests: `test/orchestrator.test.ts`, `test/spawnWorker.test.ts`, `FakeSpawnWorker` in `test/helpers.ts`;
  the `up`/lean/ensureSession/attachScript tests in `test/cli.test.ts`.

**[STRIP — drop spawn calls + params]**
- `src/dispatch.ts` → remove `orch` param, **the `autoSpawnOf` Map (line 22)** (dead after the gate
  goes), and lines 26 & 28; signature becomes `dispatch(db, cfg, sse, channelId, senderId, now)`
  (budget gate + `plan` + resolveWaiter/poke only). [#6]
- `src/index.ts` → remove the Orchestrator construction, `realSpawnWorker` import, `reconcile()`,
  shutdown `idle()`+spawn_runs kill; drop `orchestrator` from the `buildApp(...)` and `mcpMount(...)`
  calls. **Also remove `probeClaude`/`getClaudeHelp` and `healthProbe`** (the daemon no longer spawns
  claude; `/health` returning `claude:false` would mislead) → `/health` returns `{ ok: true }`. [#15]
- `src/http.ts` → remove the `orchestrator` field from the `AppDeps` **interface** + destructure;
  delete the `forget` (member rm @118, room rm @134) and `noteAgentActivity` (cursor @149) calls
  (nothing replaces them — no in-memory state to clean); `dispatch(...)` loses orch. [#7]
- `src/mcp.ts` → drop `orch` from `ToolDeps`; `dispatch(...)` loses orch; remove spawn_headless
  (tool + schema + case).
- `src/registry.ts` → `renameAgent` drops the `spawn_runs` UPDATE — **in the same commit as the
  db.ts table removal** (else "no such table" on a fresh db). [#9] Remove spawn-only fns
  `resetToken`/`getSessionId`/`setSessionId`/`setSpawnDisabled`. **`verifyToken` + `token_hash` are
  vestigial** (v2 auth uses only `X-Squad-Agent`, never the token) → remove `verifyToken`; leave the
  `token_hash` column in `agents` as harmless dead (no migration). [#14]
- `src/retention.ts` → remove the `spawn_runs` DELETE from `pruneOld`; return type becomes
  `{ messagesDeleted }`. [#8]
- `agents` columns `auto_spawn`/`spawn_disabled`/`session_id`/`token_hash` become **vestigial** —
  left in the schema (no migration; harmless), no longer read; `recipientInfos` stops returning autoSpawn (or leaves it unused).

**[PRESERVE]** `src/sse.ts` (whole live path), the live MCP tools (`join`/`next_message`/`send`/
`inbox`/`groups`), `delivered`/`cursors`/`channels`/`memberships`/`messages` tables, all the
room/member CRUD from the prior redesign (`f2d739f`/`7fb0f24`).

**[REWRITE tests]**
- `test/e2e.test.ts` — prove the recursive army (boss→plt→sqd) via **live members** in-process (like
  `test/mcp.test.ts`), not spawn cascade. **Structure to avoid deadlock** [#13]: park all waiters
  first (boss in company, plt1 in company+platoon1, sqd in platoon1), THEN send boss's order; await
  sqd's park resolve → sqd `send`s up → await plt1's platoon1 resolve → plt1 `send`s up → await boss
  resolve. (No orchestrator; offline members would just queue.)
- `test/http.test.ts` — drop `orch.idle()` / worker-call assertions; assert `dispatch` delivered.
- `test/dispatch.test.ts` — keep the resolveWaiter (live) test; drop the enqueue/armFallback test.
- `test/retention.test.ts` — stop inserting into / asserting on `spawn_runs`; assert only `messagesDeleted`. [#8]
- `test/registry.test.ts` — remove the `verifyToken`/`resetToken` cases. [#10]
- `test/config.test.ts` — drop assertions on the removed spawn config fields. [#12]
- `test/cli.test.ts` — also add an **anonymous-tools guard** unit test for A1 (empty `agentId` →
  `join`/`send`/`next_message`/`inbox` resolve `{error}`, `groups` works) once A1 lands.

---

## Call graph — `dispatch` before/after (the heart of the change)

```
BEFORE: send → dispatch → [budget] → plan → for pokes: resolveWaiter|poke ; if autoSpawn armFallback
                                                       → for spawns: orch.enqueue → spawnOne → Bun.spawn(claude)
AFTER:  send → dispatch → [budget] → plan → for pokes: resolveWaiter|poke         (no orchestrator at all)
```
The daemon never spawns; offline members simply have orders **queued** (in `messages`) until their
named session is re-opened and loops `next_message`/reads.

## Verification (end-to-end)

1. **Unit/type**: `bun test` green after test rewrites; `bunx tsc --noEmit` clean for `src/`+`cli/`.
2. **Phase A live** (above) — on the *current* daemon, additive, no restart needed for A2/A3/A4.
3. **Phase A anonymous path** (after the A1 restart): a normal `claude` (no `SQUAD_AGENT_ID`) shows
   squad **connected** (not failed); calling `next_message`/`send`/`join`/`inbox` there returns the
   `{error:"no SQUAD_AGENT_ID…"}` value (no hang, no tool-failed loop); `groups` works.
4. **Phase B live** (throwaway daemon, new code): start daemon → `squad room create whirick` →
   `sq cmd` + `/squad:join whirick` (master), `sq w1` + `/squad:join whirick` (slave) → type a goal
   to cmd → order to w1 → live reply collected → reported. Confirm: no `spawn_runs` rows ever; killing
   a member just queues its next order (delivered on re-open). Recursive: w1 owns a sub-room, refines down.
5. **No-regression**: room/member/msg CRUD from the prior redesign still pass.

Deferred (review #16, optional follow-up): once spawn is gone, slim `AgentCard`/`validateAgentCard`
(types.ts) to drop spawn-only sub-fields (`model`/`wakePrompt`/`allowedTools`/`env`/`systemPromptAppend`),
keeping only `cwd`. Not required for correctness.

## Rollout
- Phase A first; live in it. Phase B once A is validated.
- Restart the production daemon onto the new code at the Phase B cutover (kill pid; `setsid bun cli/squad.ts serve`).
- Bump plugin (0.8.0 → 0.9.0 at Phase B — surface change). Commit per phase; trailer
  `Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>`. Update memory `squad.md`; save this plan
  to `docs/superpowers/plans/2026-06-18-squad-pure-bus.md`.

> Decision (confirmed): **squad launches nothing.** Phase B removes the entire launch surface built
> earlier this session — `up`/`down`, lean config (`ensureAgentConfig`/`agentClaudeJson`), `ensureSession`,
> `attachScript`, all briefs — along with headless + the daemon auto-spawn. Every member is opened
> manually (`sq <name>` + `/squad:join`) or is a native subagent. This is intended: the account-wide +
> manual-named model makes squad-side process launching unnecessary, and the daemon reduces to a clean
> coordination bus + room/member registry.
