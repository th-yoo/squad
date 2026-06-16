# A2A v2 — Singleton Server, Channel Hierarchy & Command Propagation

**Date:** 2026-06-16
**Status:** Draft (for review)
**Builds on:** `2026-06-16-a2a-chat-server-design.md` (v1 "engine" — channels, messages,
monotonic seq, read-cursor/delivery-watermark, membership, orchestrator spawn). v1 is
implemented and tested on `main` (57 tests). v2 is a **UX + lifecycle + auth + hierarchy
layer** on that engine, not a rewrite.

## 1. Purpose

Turn the v1 server into the way it's actually used: **one system-wide `a2a` daemon** that
a **master** ensures is running and registers itself with; **slaves self-register** to a
**group**; groups form a **hierarchical tree** (org chart); orders propagate down the tree
**by agent refinement**, army-style. `a2a` ships as a **global bun tool**.

## 2. Decisions (locked from the usage scenario)

| Area | v1 (built) | v2 (this spec) |
|---|---|---|
| Server instances | one per invocation | **one system-wide singleton daemon** |
| Start | manual `bun run src/index.ts` | `a2a` **auto-starts** the daemon if down |
| Packaging | local CLI + hand shim | **global bun tool** (`bin: a2a`) |
| Auth | two-tier tokens | **open on localhost** (bind 127.0.0.1, no tokens) |
| Registration | admin registers all cards | **agents self-register** |
| Channels | flat rooms + DMs | **hierarchical tree of paths** (a "group" = a node) |
| Down-tree messaging | n/a | **agent-mediated command propagation** (server stays per-channel) |
| Slave launch | server auto-spawn | master launches: (a) `claude` in a repo, (b) **Claude Code Task subagent**; auto-spawn retained |

## 3. The command-propagation ("army") model — the core idea

The channel tree is an **org chart**. Each non-leaf channel is *"a commander + the channel
of his direct reports."* An agent **bridges two adjacent levels**:

- it is a **subordinate member** of its **parent** channel (it receives orders there), and
- it is the **commander** of its **own** child channel (it issues orders to its reports there).

**The server performs NO automatic cross-level propagation.** Delivery stays strictly
per-channel to that channel's members — exactly the v1 engine. "Propagation" is an *agent
behavior*: a leader reads an order from its parent channel, **refines it** (selects/rewrites
a subset), and posts the refined order into its own channel. Recursion yields
company → platoon → squad.

```
            /company            (commander: master;  members: master, plt1-lead, plt2-lead)
            /  |  \
   /company/plt1      /company/plt2     (commander: plt1-lead; members: plt1-lead, sqdA, sqdB)
      /   \
 .../sqdA  .../sqdB                       (commander: sqdA-lead; members: sqdA-lead, riflemen…)

Order flow:  master posts to /company  →  plt1-lead (a member there) reads it,
             refines a subset, posts to /company/plt1  →  sqdA-lead reads, refines,
             posts to /company/plt1/sqdA …  Each hop is one agent's decision, not a broadcast.
Report flow: a subordinate posts up by writing into the same parent channel it's a member of.
```

Why this design: only an agent can "refine a subset," so refinement must live in agents,
not the server. The server stays dumb (no fan-out, no visibility rules), and the existing
membership + cursor/watermark + wake machinery already delivers everything needed.

## 4. Channel hierarchy (schema delta)

Extend v1 `channels` (additive; no engine change):

```sql
ALTER TABLE channels ADD COLUMN parent_id   TEXT;      -- NULL for a root group
ALTER TABLE channels ADD COLUMN path        TEXT;      -- materialized, e.g. "/company/plt1"
ALTER TABLE channels ADD COLUMN commander_id TEXT;     -- the agent who issues orders into THIS channel
CREATE UNIQUE INDEX chan_path ON channels(path);
```

- A **group** = a channel node addressed by `path` (POSIX-like, `/a/b/c`, segments `[a-z0-9_-]+`).
- `commander_id` is the leader of that channel. By convention that same agent is also a
  **member of `parent(path)`** (its subordinate seat). Wiring (add the leader to the parent
  channel) happens at register/launch time.
- DMs from v1 still exist as a flat reserved kind; the tree is the primary structure.
- Messages, `seq`, cursors, `delivered`, membership, wake/spawn — **unchanged**, all keyed by
  `channel_id`. Hierarchy is addressing + structure only (matches the army model: no auto-prop).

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
- One DB for the whole machine; the channel tree namespaces different projects/masters.

## 7. Roles & registration (self-service, open)

Three roles, all just agents in the tree:

- **Master / commander:** ensures the daemon is up, then `a2a register` as commander of a
  root (or any) group.
- **Leader:** a slave that also commands a sub-group (bridges two levels).
- **Slave:** registers itself to a group (joins as a member).

Registration is open (no token). `a2a register` upserts the agent (self-asserted id) and, if a
`--group <path>` is given, creates the group (if absent) and adds the agent as member (and, with
`--command`, sets `commander_id` + seats the agent in the parent channel).

## 8. Launch model

The master launches slaves two ways (both retained alongside v1 server auto-spawn):

1. **Separate `claude` process in a specified repo (repo-agnostic):**
   `a2a spawn --repo <path> --group <path> --as <id>` launches a headless `claude` in `<path>`
   that self-registers as `<id>` under `<group>` and participates. Uses scoped
   `--allowedTools "Bash(a2a:*)"` (slave can run *only* the `a2a` CLI) — no
   `--dangerously-skip-permissions`. (This is the scoped-permission work deferred from v1.)
2. **Claude Code Task subagent in the same repo:** the master's *own* Claude Code session
   spawns a subagent via its Agent/Task tool, with a brief that says "register to `<group>` via
   `a2a` and act as slave `<id>`." This is a master-session behavior, not a server feature;
   `a2a brief --group <path> --as <id>` prints the ready-to-embed brief (and the wake protocol).

Server **auto-spawn** (v1 orchestrator) remains available for cold resumable slaves; it gains
the same scoped `Bash(a2a:*)` permission so it works headlessly.

## 9. CLI / UX (global `a2a` bun tool)

```
a2a serve                                  run the daemon (foreground; auto-start execs this)
a2a status                                 daemon health + this host's tree summary
a2a register --as <id> [--group <path>] [--command]   self-register (+ join/own a group)
a2a tree [--path <p>]                      print the group tree (directory-style)
a2a mkgroup <path> [--commander <id>]      create a group node
a2a send --group <path> --text "…" [--reply <id>]      post an order/message into a group
a2a inbox                                  unread across the groups you belong to
a2a read --group <path>                    read + advance your cursor in a group
a2a spawn --repo <path> --group <path> --as <id>       launch a slave claude in a repo
a2a brief --group <path> --as <id>         print a Task-subagent brief (same-repo subagent)
```

Channels are addressed by **`--group <path>`** (resolved to `channel_id` server-side). All
commands auto-start the daemon if needed. Identity comes from `--as`/`A2A_AGENT_ID`.

## 10. Packaging as a global bun tool

- `package.json`: add `"bin": { "a2a": "./cli/a2a.ts" }`; shebang `#!/usr/bin/env bun` in
  `cli/a2a.ts`.
- Install: `bun link` in the repo (dev) or `bun install -g <pkg>` (later) → `a2a` on PATH
  system-wide. The hand-made shim from the demo is replaced by this.
- The daemon binary is the same package (`a2a serve`), so the global tool can auto-start it.

## 11. What changes in the codebase (delta from v1)

| File | Change |
|---|---|
| `src/db.ts` | add `parent_id`, `path`, `commander_id` to `channels`; `chan_path` unique index |
| `src/channels.ts` | group create-by-path, path↔id resolution, `mkgroup`, set commander + seat-in-parent; tree query |
| `src/auth.ts` | collapse to localhost-trust `agentId` from `A2A_AGENT_ID`; drop token tiers |
| `src/http.ts` | drop token gating; accept `--group` paths; add `/groups` tree + register-open; `senderId` from `A2A_AGENT_ID` |
| `src/registry.ts` | open self-registration; remove token mint/verify (or make optional) |
| `src/spawnWorker.ts` | scoped `--allowedTools "Bash(a2a:*)"` + optional `--permission-mode` (the deferred work) |
| `src/server-lifecycle.ts` (new) | pidfile/portfile under `~/.a2a/`, discovery + single-flight auto-start |
| `cli/a2a.ts` | new commands (§9), auto-start-on-any-command, `--group` path UX, `bin` shebang |
| `package.json` | `bin: a2a` |
| `skill/a2a-chat/SKILL.md` | rewrite for self-register + group paths + army refine-and-forward protocol |
| tests | hierarchy, path resolution, open-auth, lifecycle discovery/single-flight, scoped-spawn argv, refine-forward e2e |

The message/seq/cursor/watermark/orchestrator core is **unchanged** — v2 reuses it.

## 12. Open questions for review

1. **Order/report channel split:** in §3, a leader both *receives* orders and *sends* reports
   in the **same** parent channel (one channel per parent↔children relationship). Is one
   shared channel per level right, or do you want separate "orders down" vs "reports up"
   channels per node? (One-channel is simpler and matches a real radio net.)
2. **Group lifecycle:** when a master exits, do its groups persist in the singleton (so slaves
   can keep going / be re-attached), or get torn down? (Default proposed: persist.)
3. **Removing tokens entirely vs keeping them optional** behind a flag for the rare networked
   case. (Default proposed: remove for v2 simplicity; localhost-only.)
