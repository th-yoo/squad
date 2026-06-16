# A2A v2 — Singleton Server, Named Groups & Recursive 1-vs-N

**Date:** 2026-06-16
**Status:** Approved (review complete, §12 decisions closed) — ready for implementation
planning. NO tree/path machinery; hierarchy is the existing 1-vs-N relationship applied
**recursively** (a slave can have its own slaves), which the v1 engine already supports via
multi-group membership + cross-group wake.
**Builds on:** `2026-06-16-a2a-chat-server-design.md` (v1 "engine" — channels, messages,
monotonic seq, read-cursor/delivery-watermark, membership, orchestrator spawn). v1 is
implemented and tested on `main` (57 tests). v2 is a **UX + lifecycle + auth + hierarchy
layer** on that engine, not a rewrite.

## 1. Purpose

Turn the v1 server into the way it's actually used: **one system-wide `a2a` daemon** that
a **master** ensures is running and registers itself with; **slaves self-register** to a
**group** (a named 1-vs-N unit); and any slave can itself become the master of its **own**
group of sub-slaves — the same 1-vs-N relationship **recursively**. Orders flow down by
**agent refinement** (army-style), reports flow up — all on the plain v1 per-group engine.
`a2a` ships as a **global bun tool**.

## 2. Decisions (locked from the usage scenario)

| Area | v1 (built) | v2 (this spec) |
|---|---|---|
| Server instances | one per invocation | **one system-wide singleton daemon** |
| Start | manual `bun run src/index.ts` | `a2a` **auto-starts** the daemon if down |
| Packaging | local CLI + hand shim | **global bun tool** (`bin: a2a`) |
| Auth | two-tier tokens | **open on localhost** (bind 127.0.0.1, no tokens) |
| Registration | admin registers all cards | **agents self-register** |
| Channels | flat rooms + DMs | **named groups** (a group = one 1-vs-N channel); recursion via multi-group membership |
| Hierarchy | n/a | **emergent**: an agent is a slave in group A and the master of group B; no tree schema |
| Down/up messaging | n/a | **agent-mediated** refine-and-forward across the two groups a bridging agent belongs to |
| Slave launch | server auto-spawn | master launches: (a) `claude` in a repo, (b) **Claude Code Task subagent**; auto-spawn retained |

## 3. The model — recursive 1-vs-N (the "army")

A **group** is the v1 1-vs-N unit: **one master + N slaves**, sharing one channel. Nothing new.

The hierarchy is **emergent, not a data structure**: an agent can belong to **more than one
group** — a *slave* in group A (its parent), and the *master* of group B (its own slaves).
That single fact, applied recursively, is the whole army. "A slave has its slaves."

```
   group "company"      master = boss ;  slaves = plt1, plt2
   group "platoon1"     master = plt1 ;  slaves = sqdA, sqdB      ← plt1 is a SLAVE in "company"
   group "squadA"       master = sqdA ;  slaves = r1, r2          ← sqdA is a SLAVE in "platoon1"

Order flow:  boss posts to "company"  →  plt1 (a slave there) is woken, REFINES a subset,
             posts to "platoon1" as its master  →  sqdA (a slave there) woken, refines,
             posts to "squadA"  …   Each hop is one agent reading one group and writing another.
Report flow: sqdA aggregates squadA replies, posts a report up into "platoon1"; plt1 aggregates
             and reports up into "company". Up and down are just the two groups the agent is in.
```

**The server does nothing special** — no tree, no propagation, no fan-out. It delivers
per-group exactly like v1. Two v1 facts already make the recursion work:
1. an agent may be a member of many groups, and
2. the orchestrator's wake-set is **cross-group** — when any of an agent's groups has unread,
   the agent is woken and its `inbox` shows all of them together.

So a bridging agent (plt1) gets woken by a parent order, and — in the same turn or a later one
— refines and forwards it into its child group. Refinement is agent behavior (only an agent can
select/rewrite a subset); the server stays dumb. Reports up = the agent posting into its parent
group, where its own master is a member.

## 4. Schema delta (minimal — no tree)

Groups are just **named channels**. The only change v1 needs is a human-usable group name and a
per-group master designation:

```sql
ALTER TABLE channels ADD COLUMN group_name TEXT;   -- unique human name, e.g. "platoon1" (NULL for v1 dm/uuid rooms)
ALTER TABLE channels ADD COLUMN master_id  TEXT;   -- the "1" of this 1-vs-N group (its coordinator)
CREATE UNIQUE INDEX chan_group ON channels(group_name);
```

- A **group** = a channel with a `group_name`; agents join it by name.
- `master_id` records who coordinates the group (informational + used to mark the non-auto-spawn
  coordinator). Everyone else in the group is a slave.
- **No `parent_id`, no `path`, no tree.** A group has no idea who's "above" it — the hierarchy
  lives only in the fact that the group's master is also a slave in some *other* group.
- Messages, `seq`, `cursors`, `delivered`, membership, wake/spawn — **completely unchanged**.
  Group names are just a lookup over `channel_id`.

## 5. Trust model (v2 — explicit reversal of v1 tokens)

The singleton is **single-host, localhost-only**. Per the usage decision ("open on
localhost"):

- Server binds **127.0.0.1** exclusively; never exposed to the network.
- **No tokens.** Endpoints are open to any local process. `senderId` is taken from
  `A2A_AGENT_ID` (header/body) and **trusted** — identities are self-asserted.
- This deliberately drops v1's admin/per-agent tokens and impersonation protection. The
  justification is the explicit trusted-single-host model. (Spawn-field validation from v1 —
  `cwd` under a workdir root, env denylist, tool allowlist — is **kept**, since the spawn path
  still executes `claude`.)
- The v1 token code becomes optional/removed; `auth.ts` collapses to "resolve agentId from
  `A2A_AGENT_ID`, default-trust on localhost."

## 6. Singleton server lifecycle

- **Fixed home:** `~/.a2a/` holds `a2a.db`, `server.pid`, `server.port` (default port 4319).
- **Discovery:** any `a2a` command first checks `GET 127.0.0.1:<port>/health`. If healthy →
  use it. If not → **auto-start**: spawn the daemon detached (`a2a serve`), poll `/health`
  until ready (timeout), then proceed.
- **`a2a serve`** runs the server in the foreground (what the daemon launch execs). It writes
  the pidfile/portfile and removes them on graceful shutdown.
- **Single-flight start:** if two `a2a` commands race to start the daemon, one wins (atomic
  pidfile create / port bind EADDRINUSE); the loser detects the now-healthy server and uses it.
- One DB for the whole machine; distinct `group_name`s namespace different projects/masters.

## 7. Roles & registration (self-service, open)

Three roles, all just agents in groups:

- **Master:** ensures the daemon is up, then `a2a register --master` as the coordinator of a
  group.
- **Leader:** a slave in one group that is also the **master** of its own group (bridges two
  levels) — this is what "a slave has its slaves" means.
- **Slave:** registers itself into a group (joins as a member).

Registration is open (no token). `a2a register --as <id> --group <name>` upserts the agent
(self-asserted id), creates the group if absent, and adds the agent as a member. `--master`
sets the agent as that group's `master_id` (the coordinator). To bridge levels, an agent simply
registers into two groups — as a slave in one, with `--master` in another. No tree wiring.

## 8. Launch model

The master launches slaves two ways (both retained alongside v1 server auto-spawn):

1. **Separate `claude` process in a specified repo (repo-agnostic):**
   `a2a spawn --repo <dir> --group <name> --as <id>` launches a headless `claude` in `<dir>`
   that self-registers as `<id>` into group `<name>` and participates. Uses scoped
   `--allowedTools "Bash(a2a:*)"` (slave can run *only* the `a2a` CLI) — no
   `--dangerously-skip-permissions`. (This is the scoped-permission work deferred from v1.)
2. **Claude Code Task subagent in the same repo:** the master's *own* Claude Code session
   spawns a subagent via its Agent/Task tool, with a brief that says "register to `<group>` via
   `a2a` and act as slave `<id>`." This is a master-session behavior, not a server feature;
   `a2a brief --group <name> --as <id>` prints the ready-to-embed brief (and the wake protocol).

Server **auto-spawn** (v1 orchestrator) remains available for cold resumable slaves; it gains
the same scoped `Bash(a2a:*)` permission so it works headlessly.

## 9. CLI / UX (global `a2a` bun tool)

```
a2a serve                                  run the daemon (foreground; auto-start execs this)
a2a status                                 daemon health + groups summary
a2a register --as <id> --group <name> [--master]       self-register; join (or own) a group
a2a groups                                 list groups + their members/master
a2a send --group <name> --text "…" [--reply <id>]      post an order/message into a group
a2a inbox                                  unread across all groups you belong to
a2a read --group <name>                    read + advance your cursor in a group
a2a spawn --repo <dir> --group <name> --as <id>        launch a slave claude in a repo dir
a2a brief --group <name> --as <id>         print a Task-subagent brief (same-repo subagent)
```

Groups are addressed by **`--group <name>`** (resolved to `channel_id` server-side); `--repo`
is a filesystem directory. All commands auto-start the daemon if needed. Identity comes from
`--as` / `A2A_AGENT_ID`.

## 10. Packaging as a global bun tool

- `package.json`: add `"bin": { "a2a": "./cli/a2a.ts" }`; shebang `#!/usr/bin/env bun` in
  `cli/a2a.ts`.
- Install: `bun link` in the repo (dev) or `bun install -g <pkg>` (later) → `a2a` on PATH
  system-wide. The hand-made shim from the demo is replaced by this.
- The daemon binary is the same package (`a2a serve`), so the global tool can auto-start it.

## 11. What changes in the codebase (delta from v1)

| File | Change |
|---|---|
| `src/db.ts` | add `group_name`, `master_id` to `channels`; `chan_group` unique index |
| `src/channels.ts` | create-group-by-name, name↔id resolution, set `master_id`, join-by-name |
| `src/auth.ts` | collapse to localhost-trust `agentId` from `A2A_AGENT_ID`; drop token tiers |
| `src/http.ts` | drop token gating; resolve `--group` names→`channel_id`; add `/groups` list + open register; `senderId` from `A2A_AGENT_ID` |
| `src/registry.ts` | open self-registration; remove token mint/verify (or make optional) |
| `src/spawnWorker.ts` | scoped `--allowedTools "Bash(a2a:*)"` + optional `--permission-mode` (the deferred work) |
| `src/server-lifecycle.ts` (new) | pidfile/portfile under `~/.a2a/`, discovery + single-flight auto-start |
| `cli/a2a.ts` | new commands (§9), auto-start-on-any-command, `--group` path UX, `bin` shebang |
| `package.json` | `bin: a2a` |
| `skill/a2a-chat/SKILL.md` | rewrite for self-register + group names + army refine-and-forward protocol |
| tests | hierarchy, path resolution, open-auth, lifecycle discovery/single-flight, scoped-spawn argv, refine-forward e2e |

The message/seq/cursor/watermark/orchestrator core is **unchanged** — v2 reuses it.

## 12. Decisions (closed in review)

1. **Group lifecycle:** **persist** — groups + history survive in the singleton; slaves can keep
   going or be re-attached. Master exit does not tear down its groups.
2. **Tokens:** **removed** — localhost-only trust, bind `127.0.0.1`, identities self-asserted via
   `A2A_AGENT_ID`. (Spawn-field validation kept.)
3. **Launch:** **both, phased** — explicit `a2a spawn` (and Task-subagent `a2a brief`) to *enlist*
   agents into the org; server **auto-spawn** to *operate* it (orders cascade down hands-free via
   cross-group wake + the scoped `Bash(a2a:*)` permission). Polish both.
