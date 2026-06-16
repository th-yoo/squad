# Squad — rename from `a2a` + local Claude Code plugin — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (recommended here — see Execution Notes) or superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rename the whole project `a2a` → `squad` (code, runtime, repo dir, shim) and package the repo itself as a local Claude Code plugin (`squad-chat` skill + `/squad:status|spawn|send|collect`).

**Architecture:** Two pre-move phases edit the working tree in place at `/home/yoo/tools/a2a` (identifier sweep guarded by the existing 71 tests; then add plugin manifests + commands). A final cutover phase performs the irreversible environment ops — kill old daemon, physically `mv` the repo dir, rebuild the `~/.local/bin/squad` shim, start the squad daemon under `~/.squad`, install the plugin.

**Tech Stack:** Bun + TypeScript, `bun:sqlite`, Claude Code plugin (`.claude-plugin/plugin.json` + local `marketplace.json`).

**Spec:** `docs/superpowers/specs/2026-06-16-squad-rename-and-plugin-design.md` (code-architect review incorporated).

---

## Call graph (runtime wiring — rename touch-points marked ◆)

```
squad (shim ~/.local/bin/squad)
  └─ bun cli/squad.ts : main()
       ├─ ensureServer(homeFrom(env))                 ◆ SQUAD_HOME, ~/.squad
       │     └─ start(): bun cli/squad.ts serve
       │           └─ boot(loadConfig())  [src/index.ts]
       │                ├─ openDb(cfg.dbPath)          ◆ ~/.squad/squad.db
       │                ├─ buildApp({db, cfg, orchestrator, sse})  [src/http.ts]
       │                │     └─ auth: header lookup    ◆ x-squad-agent / X-Squad-Agent
       │                └─ new Orchestrator(...)        [src/orchestrator.ts]
       │                      └─ spawnWorker.run(input) [src/spawnWorker.ts]
       │                            └─ claude --allowedTools "Bash(squad:*)"  ◆
       │                                       -p defaultWakePrompt(...)       ◆ "run squad ..."
       │                                       env SQUAD_SERVER_URL/AGENT_ID   ◆
       └─ launcher(spawn): claude --allowedTools "Bash(squad:*)"  ◆
                                  -p briefText(...)                ◆ "run squad ..."
```

Every ◆ is a string/identifier the Phase-1 sweep must change. The 71 tests assert
on `Bash(squad:*)`, `~/.squad/squad.db`, the header, and the prompts, so a missed
touch-point turns a test red rather than failing silently.

## Sequence diagram (what the plugin enables: `/squad:spawn` → report)

```
You          /squad:spawn      squad CLI        daemon            orchestrator      claude(slave)
 │  invoke cmd  │                  │                │                   │                 │
 ├─────────────►│                  │                │                   │                 │
 │              ├─ Bash: squad spawn --repo .. --group company --as plt1 ─►│               │
 │              │                  ├─ POST /groups/company/messages ──────►│               │
 │              │                  │                ├─ dispatch → enqueue(plt1) ──────────►│
 │              │                  │                │                   ├─ spawnWorker.run │
 │              │                  │                │                   ├─ claude -p ─────►│
 │              │                  │                │                   │   register/read  │
 │              │                  │                │◄── POST messages (report seq) ───────┤
 │  /squad:collect summarizes ◄────┴── squad read --group company ◄──────┤                │
```

## Cutover sequence (Phase 3 — ordered, irreversible)

```
1 kill old a2a daemon  →  2 rm old shim ~/.local/bin/a2a  →  3 rm -rf ~/.a2a
   →  4 mv repo dir a2a→squad  →  5 cd new path  →  6 write ~/.local/bin/squad
   →  7 squad status (daemon boots under ~/.squad)  →  8 /plugin install + /squad:status
```

---

## File Structure

**Renamed:** `cli/a2a.ts`→`cli/squad.ts`; `skill/a2a-chat/`→`skills/squad-chat/`.
**Swept (content):** all `src/*.ts`, `cli/*.ts`, `test/*.ts`, `skills/squad-chat/SKILL.md`, `.gitignore`, `package.json` (targeted).
**Created (plugin):** `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `commands/status.md`, `commands/spawn.md`, `commands/send.md`, `commands/collect.md`.
**Unchanged:** `src/` module *filenames* (none contain `a2a`), the daemon/orchestrator logic.

---

# Phase 1 — Rename sweep (in place at `/home/yoo/tools/a2a`)

### Task 1: Rename the two renamed paths

**Files:** `cli/a2a.ts`→`cli/squad.ts`; `skill/a2a-chat/`→`skills/squad-chat/`

- [ ] **Step 1: git mv both**

```bash
cd /home/yoo/tools/a2a
git mv cli/a2a.ts cli/squad.ts
git mv skill/a2a-chat skills/squad-chat
```

- [ ] **Step 2: Verify the moves**

Run: `git status --short`
Expected: `R  cli/a2a.ts -> cli/squad.ts` and `R  skill/a2a-chat/SKILL.md -> skills/squad-chat/SKILL.md`.

(Do not commit yet — the content sweep in Task 2 must land in the same commit so tests never see a half-renamed tree.)

### Task 2: Identifier sweep (ordered)

**Files:** `src/*.ts`, `cli/*.ts`, `test/*.ts`, `skills/squad-chat/SKILL.md`, `.gitignore`

- [ ] **Step 1: Run the ordered sed sweep**

```bash
cd /home/yoo/tools/a2a
FILES=$(git ls-files 'src/*.ts' 'cli/*.ts' 'test/*.ts' 'skills/squad-chat/SKILL.md' .gitignore)
sed -i \
  -e 's/Bash(a2a:\*)/Bash(squad:*)/g' \
  -e 's/X-A2A-Agent/X-Squad-Agent/g' \
  -e 's/x-a2a-agent/x-squad-agent/g' \
  -e 's/A2A_/SQUAD_/g' \
  -e 's/\bA2A\b/Squad/g' \
  -e 's/\.a2a/.squad/g' \
  -e 's/\ba2a\b/squad/g' \
  $FILES
```

Rule order rationale: literal `Bash(a2a:*)` and the header forms first; `A2A_` (env) before `\bA2A\b` (the "A2A agent" role string → "Squad agent"); the `.a2a` dotdir before the bare-word `a2a` pass (so `~/.a2a/a2a.db` → `~/.squad/squad.db`).

- [ ] **Step 2: Confirm zero residual `a2a` in swept files**

Run: `grep -rinE 'a2a' $(git ls-files 'src/*.ts' 'cli/*.ts' 'test/*.ts' 'skills/squad-chat/SKILL.md' .gitignore)`
Expected: **no output**. If anything prints, inspect and fix it by hand (likely a casing the rules missed).

### Task 3: Targeted `package.json` edit

**Files:** `package.json:2` (`name`), `package.json:11` (`bin`)

- [ ] **Step 1: Edit the two fields**

Change `"name": "a2a-server"` → `"name": "squad"`.
Change `"bin": { "a2a": "./cli/a2a.ts" }` → `"bin": { "squad": "./cli/squad.ts" }`.

- [ ] **Step 2: Verify**

Run: `grep -nE '"name"|"bin"' package.json`
Expected: `"name": "squad",` and `"bin": { "squad": "./cli/squad.ts" },`.

### Task 4: Verify the renamed code is green, then commit Phase 1

- [ ] **Step 1: Type-check**

Run: `cd /home/yoo/tools/a2a && bunx tsc --noEmit`
Expected: no errors.

- [ ] **Step 2: Full test suite**

Run: `bun test`
Expected: **71 pass / 0 fail**. (Tests assert on `Bash(squad:*)`, `~/.squad/squad.db`, `X-Squad-Agent`, swept prompts — all consistent post-sweep.)

- [ ] **Step 3: Commit**

```bash
git add -A
git commit -m "refactor(squad): rename a2a → squad across code, env, header, home, prompts

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

# Phase 2 — Plugin manifests + commands (still pre-move)

### Task 5: Plugin manifest

**Files:** Create `.claude-plugin/plugin.json`

- [ ] **Step 1: Write it**

```json
{
  "name": "squad",
  "version": "0.1.0",
  "description": "Drive the squad agent-to-agent chat daemon from Claude Code: named groups, recursive 1-vs-N command, auto-spawned slaves.",
  "author": { "name": "Yoo, Taihyung" }
}
```

- [ ] **Step 2: Validate JSON**

Run: `jq . .claude-plugin/plugin.json`
Expected: pretty-printed object, no parse error.

### Task 6: Local marketplace manifest

**Files:** Create `.claude-plugin/marketplace.json`

- [ ] **Step 1: Write it** (self-referential: the repo root is its own single-plugin marketplace)

```json
{
  "name": "squad-local",
  "owner": { "name": "Yoo, Taihyung" },
  "plugins": [
    { "name": "squad", "source": ".", "description": "squad agent-to-agent chat — local plugin" }
  ]
}
```

- [ ] **Step 2: Validate JSON**

Run: `jq . .claude-plugin/marketplace.json`
Expected: pretty-printed object, no parse error.

### Task 7: The four slash commands (flat in `commands/`)

**Files:** Create `commands/status.md`, `commands/spawn.md`, `commands/send.md`, `commands/collect.md`

- [ ] **Step 1: `commands/status.md`**

```markdown
---
description: Squad status dashboard — daemon health, groups, and your inbox
allowed-tools: Bash(squad:*)
---
Run each of these and summarize where things stand:
- `squad status` (daemon health)
- `squad groups` (groups, masters, members)
- `squad inbox` (unread per group)
Report concisely: is the daemon up, what groups exist, and where is there unread work.
```

- [ ] **Step 2: `commands/spawn.md`**

```markdown
---
description: Spawn a squad slave into a group/repo
allowed-tools: Bash(squad:*)
argument-hint: <repo-dir> <group> <agent-id>
---
Arguments: $ARGUMENTS  (expected: <repo-dir> <group> <agent-id>)
If any are missing, ask me for them. Then run:
`squad spawn --repo <repo-dir> --group <group> --as <agent-id>`
Confirm the spawn and note the agent will self-register and reply in the group.
```

- [ ] **Step 3: `commands/send.md`**

```markdown
---
description: Send an order/message into a squad group
allowed-tools: Bash(squad:*)
argument-hint: <group> <text...>
---
Arguments: $ARGUMENTS  (expected: <group> then the message text)
If the group or text is missing, ask. Then run:
`squad send --group <group> --text "<text>"`
Report the resulting message seq.
```

- [ ] **Step 4: `commands/collect.md`**

```markdown
---
description: Collect reports — read all unread squad groups and summarize
allowed-tools: Bash(squad:*)
---
1. Run `squad inbox` to see which groups have unread.
2. For each group with unread, run `squad read --group <name>` (advances the cursor).
3. Summarize the new messages per group: who reported what, and any action needed.
```

- [ ] **Step 5: Sanity-check the skill frontmatter is intact**

Run: `head -4 skills/squad-chat/SKILL.md`
Expected: frontmatter with `name: squad-chat` (the sweep changed `a2a-chat` → `squad-chat`) and a `description:` line.

- [ ] **Step 6: Commit Phase 2**

```bash
git add -A
git commit -m "feat(squad): local Claude Code plugin — manifest, marketplace, /squad:* commands

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

# Phase 3 — Cutover (irreversible environment ops)

> Run these in order. After Step (Task 9) the old `a2a` binary/daemon are gone; after Task 10 the working path is `/home/yoo/tools/squad`.

### Task 8: Retire the old daemon and shim

- [ ] **Step 1: Kill the running a2a daemon (best-effort) and remove old state + shim**

```bash
kill "$(cat ~/.a2a/server.pid 2>/dev/null)" 2>/dev/null || true
rm -f ~/.local/bin/a2a
rm -rf ~/.a2a
echo "old daemon/shim/home cleared"
```

- [ ] **Step 2: Confirm the old binary is gone**

Run: `which a2a || echo "a2a gone (expected)"`
Expected: `a2a gone (expected)`.

### Task 9: Move the repo directory

- [ ] **Step 1: Move it** (the untracked `src/db.ts.tmp.*` stray rides along — leave it)

```bash
mv /home/yoo/tools/a2a /home/yoo/tools/squad
```

- [ ] **Step 2: Re-root the shell at the new path** (approve the `cd` prompt if asked)

```bash
cd /home/yoo/tools/squad && git status --short && git log --oneline -2
```
Expected: git works from the new path; the two Phase-1/2 commits are present.

### Task 10: Rebuild the shim for `squad`

- [ ] **Step 1: Write the shim**

```bash
printf '#!/bin/sh\nexec bun /home/yoo/tools/squad/cli/squad.ts "$@"\n' > ~/.local/bin/squad
chmod +x ~/.local/bin/squad
```

- [ ] **Step 2: Verify it resolves**

Run: `which squad && cat ~/.local/bin/squad`
Expected: `/home/yoo/.local/bin/squad` and the two-line shim pointing at `cli/squad.ts`.

### Task 11: Smoke-test the renamed runtime

- [ ] **Step 1: Daemon health (auto-starts under ~/.squad)**

Run: `squad status`
Expected: `{"ok":true,"claude":true}`.

- [ ] **Step 2: Confirm the home + DB filename**

Run: `ls ~/.squad`
Expected: includes `squad.db`, `server.pid`, `server.port` (no `a2a.db`).

- [ ] **Step 3: End-to-end identity/groups smoke**

```bash
squad register --as boss --group company --master
squad send --group company --as boss --text "rename smoke"
squad groups --as boss
```
Expected: `registered boss in company`; a message JSON with `seq`; groups list showing `company`/`boss`.

- [ ] **Step 4: Re-run the suite from the new path**

Run: `cd /home/yoo/tools/squad && bun test`
Expected: **71 pass / 0 fail**.

### Task 12: Install + verify the plugin (resolves spec item B4)

- [ ] **Step 1: Add the local marketplace and install** (interactive slash commands, run by the user in the CC prompt)

```
/plugin marketplace add /home/yoo/tools/squad
/plugin install squad@squad-local
```
Expected: marketplace `squad-local` added; plugin `squad` installed. **If install rejects the dual-role root** (plugin + marketplace in one `.claude-plugin/`), fall back: create `/home/yoo/tools/squad-marketplace/.claude-plugin/marketplace.json` whose entry uses `"source": "../squad"`, and `/plugin marketplace add /home/yoo/tools/squad-marketplace`.

- [ ] **Step 2: Verify the skill + commands loaded**

Run `/squad:status` in the CC prompt.
Expected: the command runs `squad status`/`groups`/`inbox` and summarizes — confirming both the command namespace (`/squad:`) and the `squad` binary wiring.

### Task 13: Update project memory

**Files:** `/home/yoo/.claude/projects/-home-yoo-tools-a2a/memory/a2a-chat-server.md` and `MEMORY.md`

- [ ] **Step 1: Record the rename + plugin** in the memory file (project path now `/home/yoo/tools/squad`; binary `squad`; plugin installed). Update the `MEMORY.md` index line. Note the memory dir is still keyed to the old `-home-yoo-tools-a2a` path (Claude Code derives it from the path at session start); a future session opened from the new path will use `-home-yoo-tools-squad` — flag for manual migration if desired.

---

## Execution Notes (why inline, not subagents)

- The repo **`mv` mid-session** invalidates the shell CWD; a fresh subagent per task would fight the moving path. The **Read-truncation memory hook** also degrades subagents reading source. Inline execution with checkpoints after Phase 1, Phase 2, and each Phase-3 task is safer.
- **Hard checkpoints:** after Task 4 (Phase 1 green), after Task 7 (plugin committed), and after Task 11 (renamed runtime green) — stop and confirm before the next phase.

## Self-Review (against the spec)

- **Rename map coverage:** binary/file ✓(T1), 21 env vars ✓(T2 r4), header upper+lower ✓(T2 r2-3), `Bash(a2a:*)` ✓(T2 r1), `a2a.db` ✓(T2 r6-7), `~/.a2a` ✓(T2 r6), prompts/role-string ✓(T2 r5,7), `package.json` ✓(T3), repo dir ✓(T9), shim ✓(T8/T10), `.gitignore` ✓(T2). Memory ✓(T13).
- **Plugin coverage:** plugin.json ✓(T5), marketplace.json ✓(T6), flat `/squad:*` commands ✓(T7), skill auto-load ✓(via plugin), install + B4 fallback ✓(T12).
- **Placeholder scan:** none — every step has exact commands/content.
- **Consistency:** `squad.db`, `~/.squad`, `Bash(squad:*)`, `X-Squad-Agent`, `SQUAD_*` used identically across tasks.
- **Rejected review items honored:** tsconfig step kept (T4, exists); `db.ts.tmp` stray left (T9).
