# Squad — rename from `a2a` + Claude Code plugin (design)

- **Date:** 2026-06-16
- **Status:** brainstorm approved; code-architect review incorporated; pending user spec review
- **Supersedes naming of:** the `a2a` chat server (v1 + v2, now merged to `main`)

## Summary

Rename the project from `a2a` to **`squad`** across code, runtime, and every
user-facing surface, then package **the repo itself** as a local Claude Code
plugin. The plugin auto-loads the `squad-chat` skill and adds four
colon-namespaced slash commands (`/squad:status`, `/squad:spawn`,
`/squad:send`, `/squad:collect`) for driving the system from a normal Claude
Code session. The headless-slave model (`Bash(squad:*)` + inline brief) is
unchanged.

## Motivation

- **Name collision:** "a2a" reads as the formal Agent2Agent (A2A) protocol,
  which this project does **not** implement. Renaming removes the misleading
  association.
- **Local convenience:** today the `a2a-chat` skill exists in the repo but is
  not installed, so nothing auto-loads it; coordinating means typing raw CLI.
  A plugin auto-loads the skill and adds coordinator commands.

## Goals

1. No `a2a` left in code, runtime, or any surface a user/agent touches.
2. The repo installs as a Claude Code plugin from a local marketplace.
3. Existing behavior and the 71-test suite preserved (green after rename).

## Non-goals

- No MCP server. Keep the CLI + `Bash(squad:*)` model (headless slaves rely on
  it).
- No distribution beyond this machine (no public marketplace).
- No change to daemon/groups/orchestrator behavior. **Port stays 4319.**

---

## Phase 1 — Rename `a2a` → `squad`

### Identifier map (exact)

| a2a | squad |
|---|---|
| binary `a2a` | `squad` |
| `cli/a2a.ts` | `cli/squad.ts` |
| `package.json` `name` `"a2a-server"` (targeted edit, not blanket) + `bin.a2a` | `"squad"` + `bin.squad` |
| env vars (21): `A2A_AGENT_ID`, `A2A_ALLOWED_TOOLS`, `A2A_BIND`, `A2A_CLAUDE_BIN`, `A2A_DB_PATH`, `A2A_DRAIN_GRACE_MS`, `A2A_ENV_DENYLIST`, `A2A_HOME`, `A2A_INBOX_PEEK`, `A2A_MAX_CONCURRENT_SLAVES`, `A2A_PERMISSION_MODE`, `A2A_POKE_FALLBACK_MS`, `A2A_PORT`, `A2A_RETAIN_MIN`, `A2A_RETENTION_DAYS`, `A2A_SERVER_URL`, `A2A_SPAWN_RETRIES`, `A2A_SPAWN_TIMEOUT_MS`, `A2A_TOKEN`†, `A2A_TURN_BUDGET`, `A2A_WORKDIR_ROOT` | `SQUAD_*` (same suffixes) |
| HTTP header `X-A2A-Agent` (`src/auth.ts:6` lowercased lookup; `cli/a2a.ts:41`) | `X-Squad-Agent` |
| scoped permission grant `Bash(a2a:*)` (`src/spawnWorker.ts:22`, `cli/a2a.ts:98`, `test/spawnWorker.test.ts:29,36`) — **load-bearing**: it's the only command headless slaves may run | `Bash(squad:*)` |
| DB filename default `a2a.db` (`src/config.ts:26`, `src/serverLifecycle.ts:10`, `test/config.test.ts:7`, `.gitignore:9`) | `squad.db` → default home path becomes `~/.squad/squad.db` |
| home dir default `~/.a2a/` (`src/config.ts:21`, `src/serverLifecycle.ts:7`) | `~/.squad/` |
| operator log strings `a2a daemon …` / `a2a-server …` (`src/index.ts:41,46`, `src/serverLifecycle.ts:50`) | `squad …` (covered by the general sweep) |
| skill `skill/a2a-chat/` | `skills/squad-chat/` (also relocated for plugin layout) |
| inline prompts — `briefText` (`cli/a2a.ts:21`), `defaultWakePrompt` (`src/orchestrator.ts:26`): "You are A2A agent …, run `a2a …`" | "You are a Squad agent …, run `squad …`" |
| repo dir `/home/yoo/tools/a2a` | `/home/yoo/tools/squad` |
| shim `~/.local/bin/a2a` | `~/.local/bin/squad` (`exec bun /home/yoo/tools/squad/cli/squad.ts "$@"`) |
| project-memory dir key `-home-yoo-tools-a2a` | `-home-yoo-tools-squad` (path-derived) |

† **`A2A_TOKEN` is vestigial** — `src/orchestrator.ts:158` injects it into every spawn, but v2 auth (`src/auth.ts`) never reads it and `cli/a2a.ts`'s `CliEnv` doesn't declare it (dead v1 artifact). Rename it to `SQUAD_TOKEN` for consistency now; schedule removal of the dead injection as a follow-up (out of scope here).

### Files touched (code/runtime)

`src/` (8 files, ~43 hits), `cli/squad.ts` (~16), `test/` (7 files, ~32),
`package.json` (3, targeted), `skills/squad-chat/SKILL.md` (~20), `.gitignore`
(1 comment).

### Historical docs — decision (for review)

`docs/` holds ~368 `a2a` occurrences, almost all in the **historical** specs and
plans (`2026-06-16-a2a-chat-server-*`, `2026-06-16-a2a-v2-*`). **Recommendation:
leave them unchanged** as dated historical artifacts — they accurately record
the project under its prior name. Only this spec and the forthcoming plan are
squad-named. *(Alternative if preferred: rename the historical files and sweep
their contents too.)*

### Method / ordering

1. **Retire the old daemon + old shim:** `kill $(cat ~/.a2a/server.pid)`
   (best-effort); `rm -f ~/.local/bin/a2a` (remove the stale shim *before* the
   move so no CLI call can re-spawn against a vanishing path); `rm -rf ~/.a2a`
   — contains only demo data.
2. **Move the repo:** `mv /home/yoo/tools/a2a /home/yoo/tools/squad` (the `.git`
   dir moves with it; history preserved). The untracked `src/db.ts.tmp.*` stray
   rides along — **leave it, do not delete** (predates this work; gitignored).
3. **Rename paths:** `git mv cli/a2a.ts cli/squad.ts`;
   `git mv skill/a2a-chat skills/squad-chat` (creates the new top-level
   `skills/` dir; no collision).
4. **Sweep identifiers** over `src cli test skills .gitignore` in this exact
   order (run on the new `/home/yoo/tools/squad` tree). Order matters — specific
   literals before the general word-boundary pass:
   1. `s/Bash(a2a:\*)/Bash(squad:*)/g` — literal (the scoped grant)
   2. `s/X-A2A-Agent/X-Squad-Agent/g`
   3. `s/A2A_/SQUAD_/g` — all 21 env vars in one shot
   4. `s/\.a2a/.squad/g` — the `~/.a2a` dotdir
   5. `s/\ba2a\b/squad/g` — remaining lowercase: `a2a.db`→`squad.db`,
      `a2a-server`→`squad-server`, log strings, prompt command words, the CLI
      shebang path
   Then **review the full `git diff`** before proceeding (the sweep is the main
   risk surface; the 71 tests are the runtime guard).
5. **Targeted `package.json` edit** (not blanket): `name` `"a2a-server"` →
   `"squad"`; `bin` `{ "a2a": "./cli/a2a.ts" }` → `{ "squad": "./cli/squad.ts" }`.
6. **Rebuild the shim** `~/.local/bin/squad` →
   `exec bun /home/yoo/tools/squad/cli/squad.ts "$@"`, `chmod +x`.
7. **Verify:** `bun test` → **71/0**; `bunx tsc --noEmit` → 0 errors
   (`tsconfig.json` exists at repo root).
8. **Cutover:** start the squad daemon under `~/.squad`; smoke `squad status`
   (confirms `~/.squad/squad.db` + `X-Squad-Agent` path end-to-end).

### Risks & mitigations

- **`sed` over-match** on the `a2a` substring inside unrelated words → use
  word boundaries / specific patterns; **review the full diff**; the 71 tests
  guard runtime behavior.
- **Project-memory relocation:** the auto-memory dir is keyed by repo path
  (`-home-yoo-tools-a2a`). After the move, update memory paths and the
  `a2a-chat-server` memory file → `squad`. Flag for a follow-up memory edit.

---

## Phase 2 — `squad` Claude Code plugin

### Layout (repo root **is** the plugin)

```
/home/yoo/tools/squad/
├─ .claude-plugin/
│   ├─ plugin.json          # name: squad, version, description
│   └─ marketplace.json     # local marketplace listing this plugin (source ".")
├─ skills/squad-chat/SKILL.md   # auto-loaded by the plugin
├─ commands/                # FLAT — the /squad: prefix comes from plugin name, NOT a subdir
│   ├─ status.md   → /squad:status
│   ├─ spawn.md    → /squad:spawn
│   ├─ send.md     → /squad:send
│   └─ collect.md  → /squad:collect
└─ src/ cli/ test/ …        # daemon/CLI; ignored by the plugin loader
```

**Namespacing (corrected per review):** command files live **directly** in
`commands/` (not `commands/squad/`). Claude Code derives the invocation as
`/<plugin-name>:<command-file-stem>`, so plugin `name: "squad"` +
`commands/status.md` → `/squad:status`. A `commands/squad/` subdir would push
the name into the command path instead.

**Combined marketplace+plugin at the repo root (verify at install):** the root
holds both `.claude-plugin/plugin.json` (it's a plugin) and
`.claude-plugin/marketplace.json` with `plugins: [{ name: "squad", source: "." }]`
(it's also its own marketplace). This self-referential layout is expected to
work, but is the one piece to confirm empirically: if `/plugin install` rejects
the dual-role dir, fall back to a tiny sibling marketplace dir whose entry has
`source: "../squad"`.

### Manifests

- `plugin.json`: `{ "name": "squad", "version": "0.1.0", "description": "…",
  "author": { "name": "…" } }`. `skills/` and `commands/` are auto-discovered.
- `marketplace.json` (local): `{ "name": "squad-local", "owner": { "name": "…" },
  "plugins": [ { "name": "squad", "source": ".", "description": "…" } ] }`.

### Commands

Each command is a markdown file with frontmatter `description` and
`allowed-tools: Bash(squad:*)`, whose body instructs the model to run the
`squad` CLI and summarize:

- **status.md** — run `squad status`, `squad groups`, `squad inbox`; summarize
  where things stand.
- **spawn.md** — read repo/group/as from `$ARGUMENTS` (ask if missing); run
  `squad spawn --repo <dir> --group <g> --as <id>`.
- **send.md** — read group/text from `$ARGUMENTS`; run
  `squad send --group <g> --text "…"`.
- **collect.md** — run `squad inbox`, then `squad read --group <g>` for each
  group with unread; summarize the reports.

Commands depend only on the `squad` binary being on PATH (Phase 1's shim).

### Install (local)

```
/plugin marketplace add /home/yoo/tools/squad
/plugin install squad@squad-local
```

Afterward `/squad:status` … are available and `squad-chat` auto-loads.

### Data flow

`user` → `/squad:*` (command md) → Bash `squad …` → daemon (`ensureServer`
auto-start) → output → model summarizes. Same mechanics as manual CLI, one
keystroke. **Headless slaves untouched** — they still use `Bash(squad:*)` + the
inline brief.

---

## Testing

- **Phase 1:** renamed 71 tests green; `tsc --noEmit` 0 errors; manual
  `squad status` against `~/.squad`.
- **Phase 2:** `plugin.json` + `marketplace.json` parse (`jq`); skill
  frontmatter valid; manual `/plugin install` + invoke `/squad:status`.

## Rollout

One-shot: complete Phase 1 (tests green) then Phase 2. Old `~/.a2a` daemon
killed and dir removed; old `~/.local/bin/a2a` shim removed. After cutover,
update project memory (`a2a-chat-server.md` → squad) and `MEMORY.md`.
