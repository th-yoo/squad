# Plan: squad CLI redesign — hierarchical CRUD + unified launcher + persistent lean agents

## Context

Squad's CLI is flat verbs (`register`/`groups`/`send`/`read`/`spawn`/`attach`/`rename`) with
inconsistent argument order and gotchas (`SQUAD_AGENT_ID`, no room/member deletion). The model
is simple — sessions chatting in named rooms — but the surface is heavier than the function.
Redesign (agreed): **hierarchical `squad <noun> <verb>`** (slash commands too); **CRUD for rooms +
members** incl. the missing **delete/remove**; **one launcher `squad up`** (replaces attach+spawn:
tmux window + cd + lean launch + identity + join/own + brief); **persistent/resumable lean**
controllers, removable. **No backward compat.**

Decisions (locked): remove-member-of-master ⇒ **demote room to masterless** (`master_id=NULL`);
delete/remove **open to any member** (keep open-localhost trust, no roles); `--repo` defaults `$PWD`.

## Command surface

```
squad room   create <room> [--master <id>]   room ls   room get <room>
             set    <room> --master <id>      room rm <room>
squad member add <id> <room> [--master] [--live]   member ls <room>
             rename <id> <new>                       member rm <id> <room>
squad up     <id> <room> [--master] [--repo <dir>=$PWD] [--headless] [--fresh]
squad down   <id> [<room>] [--rm]            # --rm removes membership in <room> + purges session/config
squad msg    send <room> <text...> [--as <id>] [--reply <seq>]   msg read <room>   msg inbox
squad status                                  squad serve
```
Slash (one file per noun, verb = first arg): `/squad:room|member|up|down|msg|status|collect`.
Identity = `SQUAD_AGENT_ID` or `--as`. **`parseFlags` BOOL set must gain `headless`, `fresh`, `rm`, `live`**
(else they eat the next positional as a value — finding #4).

## Call graph  (CLI leaf → HTTP → daemon fn; ★ = new endpoint/fn)

```
squad <noun> <verb>            cli/squad.ts main(): dispatch on positional[0]=noun, [1]=verb
 ├ room create → callAs(MASTER, POST /agents) + callAs(MASTER, POST /groups{master:true})   ← BOTH as the master id (#3)
 │                 (MASTER = --master <id>, else the caller)
 ├ room ls     → GET  /groups                                            listGroups
 ├ room get   ★→ GET  /groups/:room                                    ★ getGroup + recipientInfos + maxSeq
 ├ room set   ★→ POST /groups/:room/master {master:<id>}               ★ setMaster(room, body.master)   (#8: master is an id string)
 ├ room rm    ★→ DELETE /groups/:room                                  ★ deleteGroup(snapshot members→tx cascade) + forget(each) + sse.dropWaiter(each)
 ├ member add  → callAs(id, POST /agents) + callAs(id, POST /groups/:room/join)
 │                 --master → callAs(id, POST /groups/:room/master {master:id})   (#9; setMaster also seats membership)
 │                 --live   → register card with autoSpawn:false
 ├ member ls  ★→ GET  /groups/:room/members                            ★ recipientInfos
 ├ member rename→ POST /rename                                           renameAgent (registry.ts:71 — cascade template)
 ├ member rm  ★→ DELETE /groups/:room/members/:id                      ★ removeMember(cascade + demote-via-UPDATE) + forget(id) + sse.dropWaiter(id)
 ├ msg send    → POST /groups/:room/messages   (text = positional.slice(3).join(" "), NOT --text — #18)
 ├ msg read    → GET  /groups/:room/messages + POST /cursors
 ├ msg inbox   → GET  /inbox
 ├ status      → GET  /health (+ /groups + /inbox)
 ├ serve       → boot()
 ├ up <id> <room>   → ensureAgentConfig + ensureSession + register/own + (tmux attach w/ sessionFlag | headless -p fresh)
 └ down <id> [<room>] [--rm] → tmux kill-window :id  (+ --rm: DELETE /groups/:room/members/:id + rm -rf agent-config/id + rm sessions/id)
```

## Sequence diagrams

**`squad up p1-ct whirick`** (default: watchable, lean, resumable slave)
```
CLI(up): ensureAgentConfig(p1-ct) → ~/.squad/agent-config/p1-ct (lean, may be null if no OAuth)
         ensureSession(p1-ct,fresh?) → {flag, sid}   // file ~/.squad/sessions/p1-ct is source of truth
         callAs(p1-ct, POST /agents)                 // register (and POST /groups/:room/master if --master)
         write p1-ct.sh: exec claude <flag> --strict-mcp-config --mcp-config … (flag=--session-id sid | --resume sid)
         tmux new-window p1-ct ⇒ sh p1-ct.sh ⇒ claude (lean) starts
         poll capture-pane → send briefLive ⇒ agent: join(whirick); loop next_message (parked)
   ← "attaching p1-ct → whirick"
```
**`squad room rm whirick`**
```
DELETE /groups/whirick → deleteGroup:
   channelId = resolveGroupId(whirick);  members = SELECT agent_id FROM memberships WHERE channel_id   ← snapshot FIRST (#10)
   tx { DELETE memberships,cursors,delivered,messages WHERE channel_id;  DELETE channels WHERE id }    ← children before channels (#1); spawn_runs untouched (agent-scoped, #11)
   return members → handler: for each → orchestrator.forget(id) + sse.dropWaiter(id)
```
**`squad member rm sl1 whirick`** (remove + demote-if-master)
```
DELETE /groups/whirick/members/sl1 → removeMember:
   tx { DELETE memberships,cursors,delivered WHERE channel_id+agent_id;
        if channels.master_id==sl1 → UPDATE channels SET master_id=NULL WHERE id }   ← direct UPDATE, NOT setMaster(null) (#7)
   handler: orchestrator.forget(sl1) + sse.dropWaiter(sl1)
   (note: member rm does NOT kill sl1's process — a live sl1 stays parked-but-unsubscribed; use `down` to stop it, #15)
```

## Changes by file

**Daemon** (no FK declarations though `foreign_keys=ON`; mirror `renameAgent` tx at registry.ts:71):
- `src/groups.ts` `deleteGroup(db,name): string[]` — snapshot member ids; tx delete children (memberships,cursors,delivered,messages) THEN the channels row; return ids. Comment: `spawn_runs` intentionally not touched (agent-scoped; in-flight runs drain — `spawnable()` returns false after membership gone).
- `src/channels.ts` `removeMember(db,channelId,agentId)` — tx delete memberships/cursors/delivered for (channel,agent); if `master_id==agentId` → `UPDATE channels SET master_id=NULL WHERE id=?` (NOT `setMaster`, which `normalizeId`-throws on null).
- `src/orchestrator.ts` `forget(agentId)` — `queue=queue.filter(≠id)`; `clearTimeout`+`fallbacks.delete(id)`; `retries.delete(id)`. Do NOT touch `running` (drains naturally; re-check `spawnable()` is false). Reachable in http handlers via `AppDeps.orchestrator` (already wired in buildApp).
- `src/http.ts` — new routes (reuse `me=resolveAgent`, no role guard): `GET /groups/:room`, `GET /groups/:room/members`, `POST /groups/:room/master` (`z.object({master:z.string().min(1)})`→setMaster), `DELETE /groups/:room`, `DELETE /groups/:room/members/:id`. The two DELETE handlers also call `orchestrator.forget` + `sse.dropWaiter` for affected members.

**CLI — `cli/squad.ts`** (logic preserved, dispatch restructured):
- `parseFlags`: add `headless,fresh,rm,live` to BOOL.
- Replace flat if-chain with noun/verb dispatch over `positional`; each leaf → the HTTP calls above (reuse `call`/`callAs`/`dump`). `room create --master`/`member add --master` use `callAs(masterId,…)` for BOTH calls.
- **`ensureSession(home,id,fresh): {flag,sid}`** — session file at **`${home.dir}/sessions/${id}`** (OUTSIDE the CLAUDE_CONFIG_DIR, independent of `ensureAgentConfig`'s null path). fresh||!exists → new uuid, persist, `flag="--session-id <uuid>"`; else read, `flag="--resume <uuid>"`. The **file is the source of truth** (the tmux path can't capture claude's stdout, so the daemon's `agents.session_id` is unused by `up`).
- **`up`** = merge `launcher`+`attach`+persistence: ensureAgentConfig + ensureSession + register(+master) + default tmux attach **or** `--headless` one-shot (`-p`, `--session-id` fresh, no resume). `--repo` default `$PWD`.
- **`attachScript(r, mcpCfg, configDir, sessionFlag)`** — new 4th param; inject into `exec claude ${sessionFlag} --strict-mcp-config …`.
- **`down <id> [<room>] [--rm]`** — `tmux kill-window -t squad:<id>`; `--rm` also `DELETE /groups/:room/members/:id` (needs `<room>` = positional[2]) + `rm -rf ~/.squad/agent-config/<id>` + `rm ~/.squad/sessions/<id>`.

**Briefs/skill/wake-prompt** (old verbs gone — update ALL CLI-flow strings): `briefText` (cli/squad.ts), **`defaultWakePrompt` (orchestrator.ts:27, was missed — #12)**, and the CLI section of `skills/squad-chat/SKILL.md` → `squad member add`, `squad msg inbox|read|send`. `briefLive`/`briefMaster` use **MCP tools** (join/next_message/send) → unchanged. (Stored `card.spawn.wakePrompt` is moot — agents are relaunched fresh.)

**Slash commands — `commands/*.md`**: **rewrite** `room.md`, `status.md`, `collect.md` (exist); **delete** `join.md`,`send.md`,`spawn.md`,`attach.md`,`rename.md`; **add** `member.md`,`up.md`,`down.md`,`msg.md`. Auto-discovered (no manifest edit). Bump `plugin.json` 0.7.0→0.8.0.

**Docs**: rewrite `docs/usage.md` + `docs/usage-tmux.md` to the new verbs.

## Test mapping — `test/cli.test.ts` (9 current → action) + `test/http.test.ts`
- "register --master creates group" → **PORT** `room create --master` (assert callAs(master) on both calls).
- "slave register joins; send→inbox→read" → **PORT** `member add` + `msg send`/`msg read`.
- "register --live autoSpawn" → **PORT** `member add --live` (autoSpawn:false).
- "attach drives tmux + brief" / "attach usage error" → **PORT** `up` (ensureAgentConfig+ensureSession+attachImpl+briefLive) / `up` usage error.
- "spawn invokes launcher" → **PORT** `up --headless`.
- "brief prints …" → **DELETE** (brief verb removed).
- "rename --to" → **PORT** `member rename`.
- "read nonexistent code 1" / "read no-unread []" → **PORT** `msg read`.
- attach `--master` test → **PORT** `up --master`. Lean-helper tests (agentClaudeJson/ensureAgentConfig) → **KEEP**; `attachScript` test → **UPDATE** for the 4th `sessionFlag` param.
- **NEW** (cli): `ensureSession` (fresh→--session-id, second→--resume, file at sessions/), `down`.
- **NEW** (http/groups): `deleteGroup` cascade (every table row for the channel gone; members returned), `removeMember` cascade + master→null demotion, `GET /groups/:room`, `GET /groups/:room/members`, `POST /groups/:room/master` (set a different member as master).

## Implementation order
1. Daemon CRUD (groups/channels/orchestrator fns + http routes + schemas) — tests first.
2. CLI hierarchical dispatch (every leaf → endpoint) + `parseFlags` BOOL update + cli tests.
3. `up`/`down` + `ensureSession` + `attachScript` 4th param + tests.
4. `briefText` + `defaultWakePrompt` + `squad-chat` skill verb updates.
5. `commands/*.md` restructure + version bump + docs rewrite.

## Risks / live verification
- **Resume round-trip**: `--session-id <uuid>` then later `--resume <uuid>` resumes history under the per-agent `CLAUDE_CONFIG_DIR`. `buildArgv` (spawnWorker.ts) confirms the flags; the round-trip needs a live check (like the lean config) before relying on it. Headless `up` does NOT resume (can't capture stdout) — documented.
- Cascades have no FK safety net — the tx must cover memberships, cursors, delivered, messages (+ channels row last).
- `member rm` of a live agent leaves it parked-but-unsubscribed — operator uses `down` to stop the process; `sse.dropWaiter` clears the waiter (else harmless ghost until stream teardown).

## Verification
1. **Unit/type**: `bun test` green; `bunx tsc --noEmit` clean for `src/`+`cli/`.
2. **Daemon CRUD (tests)**: create room + members + messages → `room get` counts → `member rm` master → `master_id` null + that member's cursors gone → `room rm` → every table row for the channel gone, members returned.
3. **Live e2e (lean)**: `squad room create whirick --master main-ct`; `squad up p1-ct whirick --repo <dir>` (window up, lean — no claude-mem/skill banners, joined); `squad msg send whirick "compute 6*7"` → `squad msg read whirick` shows the reply.
   - **Resume**: `squad down p1-ct` (no --rm) → `squad up p1-ct whirick` → p1-ct **resumes prior context** (ask it something only the first session knew).
   - `squad member rm p1-ct whirick` (gone from `member ls`); `squad room rm whirick` (gone from `room ls`); `squad down p2-ct whirick --rm` (window + membership gone + `agent-config/p2-ct` and `sessions/p2-ct` purged).
4. **Slash**: `/squad:room create …`, `/squad:up …`, `/squad:msg send …` drive the same paths.

## Rollout
- Relaunch the running `cmd`/`sl1`/`p2` on the new `up` once it lands.
- Commit per phase; trailer `Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>`.
- Save this plan to `docs/superpowers/plans/2026-06-18-squad-cli-redesign.md`; update memory `squad.md`.
