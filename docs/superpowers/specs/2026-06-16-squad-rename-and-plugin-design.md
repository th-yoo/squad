# Squad — rename from `a2a` + Claude Code plugin (design)

- **Date:** 2026-06-16
- **Status:** brainstorm approved; pending spec review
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
| `package.json` `name` `"a2a"` + `bin.a2a` | `"squad"` + `bin.squad` |
| env vars (21): `A2A_AGENT_ID`, `A2A_ALLOWED_TOOLS`, `A2A_BIND`, `A2A_CLAUDE_BIN`, `A2A_DB_PATH`, `A2A_DRAIN_GRACE_MS`, `A2A_ENV_DENYLIST`, `A2A_HOME`, `A2A_INBOX_PEEK`, `A2A_MAX_CONCURRENT_SLAVES`, `A2A_PERMISSION_MODE`, `A2A_POKE_FALLBACK_MS`, `A2A_PORT`, `A2A_RETAIN_MIN`, `A2A_RETENTION_DAYS`, `A2A_SERVER_URL`, `A2A_SPAWN_RETRIES`, `A2A_SPAWN_TIMEOUT_MS`, `A2A_TOKEN`, `A2A_TURN_BUDGET`, `A2A_WORKDIR_ROOT` | `SQUAD_*` (same suffixes) |
| HTTP header `X-A2A-Agent` | `X-Squad-Agent` |
| home dir default `~/.a2a/` (`src/config.ts:21`, `src/serverLifecycle.ts:7`) | `~/.squad/` |
| skill `skill/a2a-chat/` | `skills/squad-chat/` (also relocated for plugin layout) |
| inline prompts — `briefText` (`cli/a2a.ts:21`), `defaultWakePrompt` (`src/orchestrator.ts:26`): "run `a2a …`" | "run `squad …`" |
| repo dir `/home/yoo/tools/a2a` | `/home/yoo/tools/squad` |
| shim `~/.local/bin/a2a` | `~/.local/bin/squad` (`exec bun /home/yoo/tools/squad/cli/squad.ts "$@"`) |
| project-memory dir key `-home-yoo-tools-a2a` | `-home-yoo-tools-squad` (path-derived) |

### Files touched (code/runtime)

`src/` (8 files, ~43 hits), `cli/squad.ts` (~16), `test/` (7 files, ~32),
`package.json` (3), `skills/squad-chat/SKILL.md` (~20).

### Historical docs — decision (for review)

`docs/` holds ~368 `a2a` occurrences, almost all in the **historical** specs and
plans (`2026-06-16-a2a-chat-server-*`, `2026-06-16-a2a-v2-*`). **Recommendation:
leave them unchanged** as dated historical artifacts — they accurately record
the project under its prior name. Only this spec and the forthcoming plan are
squad-named. *(Alternative if preferred: rename the historical files and sweep
their contents too.)*

### Method / ordering

1. **Retire the old daemon:** `kill $(cat ~/.a2a/server.pid)` (best-effort);
   `rm -rf ~/.a2a` — contains only demo data.
2. **Move the repo:** `mv /home/yoo/tools/a2a /home/yoo/tools/squad` (the `.git`
   dir moves with it; history preserved).
3. **Rename paths:** `git mv cli/a2a.ts cli/squad.ts`;
   `git mv skill/a2a-chat skills/squad-chat`.
4. **Sweep identifiers** over `src cli test package.json skills` with
   word-boundary-aware `sed`:
   - `A2A_` → `SQUAD_`
   - `X-A2A-Agent` → `X-Squad-Agent`
   - home default `.a2a` → `.squad`
   - the standalone command word `a2a` → `squad` in prompt strings and the CLI
     path
   - `package.json` `name`/`bin`
5. **Rebuild the shim** `~/.local/bin/squad` (→ `cli/squad.ts`), `chmod +x`;
   remove the old `~/.local/bin/a2a`.
6. **Verify:** `bun test` → **71/0**; `bunx tsc --noEmit` → 0 errors in
   `src/`+`cli/`.
7. **Cutover:** start the squad daemon under `~/.squad`; smoke `squad status`.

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
├─ commands/squad/
│   ├─ status.md   → /squad:status
│   ├─ spawn.md    → /squad:spawn
│   ├─ send.md     → /squad:send
│   └─ collect.md  → /squad:collect
└─ src/ cli/ test/ …        # daemon/CLI; ignored by the plugin loader
```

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
