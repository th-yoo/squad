# OpenClaw acp-tmux Gateway Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bridge Slack ↔ real interactive Claude Code (in tmux) by running an isolated OpenClaw instance whose agent backend is a custom `acp-tmux` ACP runtime, plus a `cc-commands` plugin for our `!`-commands — reusing OpenClaw's Slack transport and leaving the official gateway untouched.

**Architecture:** Two third-party OpenClaw plugins in the squad repo. `acp-tmux` registers an `AcpRuntime` backend (`registerAcpRuntimeBackend`) that spawns/adopts a tmux `claude` pane, injects prompts, and streams turn output parsed from the Claude Code transcript JSONL. `cc-commands` intercepts `!`-messages via the `inbound_claim` hook and drives sessions through `getAcpSessionManager()`. Both run under an isolated `--profile ccacp` gateway with `@openclaw/slack` for transport.

**Tech Stack:** TypeScript (ESM, `"type":"module"`), Bun + `bun test`, OpenClaw `openclaw/plugin-sdk` (installed core 2026.6.10), `@openclaw/slack` + `@openclaw/acpx`-peer plugins (2026.7.1), tmux, Claude Code CLI.

## Global Constraints

- **Never touch** `~/.openclaw`, the running official gateway, or the OpenClaw Slack app `A0BDD5KUW9Z`. All work targets the isolated profile `ccacp` (`OPENCLAW_STATE_DIR`/`--profile ccacp`, state under `~/.openclaw-ccacp`) and our Squad app `A0BHRFSK66T`.
- **Isolated gateway port:** `19789`. Slack tokens come from `~/.squad/slack-gateway.env` (the Squad app's `xoxb`/`xapp`).
- **Backend id:** exactly `"acp-tmux"`. Plugin ids: `"acp-tmux"` and `"cc-commands"`. Plugins live under `~/z2/squad/plugins/<id>/`.
- **AcpRuntime contract** (core 2026.6.10, `.../dist/plugin-sdk/types.openclaw-CXiJ86ZN.d.ts:185-231`): required = `ensureSession`, `runTurn` (returns `AsyncIterable<AcpRuntimeEvent>`), `cancel`, `close`. `runTurn` MUST emit a terminal `{type:"done"}` event or core fails the turn `ACP_TURN_FAILED`.
- **`AcpRuntimeEvent` union** (same file `:126-153`): `text_delta` (`stream:"output"|"thought"`), `status`, `tool_call` (`toolCallId`,`status`,`title`), `done` (`stopReason?`), `error`. No permission member.
- **`!auto` is protocol-native:** carried through the ACP `set_mode` request (`AcpRuntime.setMode`), enforced in-pane by a PreToolUse policy file. Modes: `"normal"` ↔ `"auto"` (approve-all). No per-tool interactive approval in v1.
- **Reuse, do not fork:** import tmux/transcript logic from `src/gateway/{spawn,tail,render,sessions}.ts`. DRY, YAGNI, TDD, commit per task.
- **Trusted-tier imports:** `openclaw/plugin-sdk/acp-runtime-backend` (`registerAcpRuntimeBackend`) and `openclaw/plugin-sdk/acp-runtime` (`getAcpSessionManager`) are imported directly, not via the injected `api`. Task 1 gates that these load for a third-party plugin.

---

## File Structure

```
plugins/acp-tmux/
  openclaw.plugin.json        manifest: id, activation.onStartup, configSchema (permissionMode)
  package.json                "openclaw":{extensions:["./index.ts"]}, peerDeps openclaw
  index.ts                    definePluginEntry → registerService → registerAcpRuntimeBackend/unregister
  hooks/acp-approve.sh        PreToolUse hook: reads the per-session mode file → allow/deny
  src/acp-types.ts            local mirror of AcpRuntimeEvent/AcpRuntimeHandle (SDK-free, testable)
  src/events.ts               transcript JSONL line → AcpEvent[]  (mapTranscriptLine)
  src/session-state.ts        SessionState map + encode/decodeHandle
  src/policy.ts               mode file read/write + mode→policy mapping
  src/runtime.ts              buildRuntime(deps): AcpRuntime (ensureSession/runTurn/cancel/close/setMode/getCapabilities)
  test/*.test.ts              unit tests (bun:test)
plugins/cc-commands/
  openclaw.plugin.json        manifest: id cc-commands, activation.onStartup
  package.json                extensions:["./index.ts"], peerDeps openclaw
  index.ts                    definePluginEntry → api.on("inbound_claim", handler)
  src/commands.ts             parseCommand + routeCommand(cmd, deps): reply/actions (SDK-free, testable)
  test/*.test.ts
docs/usage-acp-tmux.md        setup + run + commands
scripts/ccacp-setup.sh        idempotent profile bootstrap (config patch, plugin installs)
~/Library/LaunchAgents/com.squad.ccacp.plist   launchd unit (Task 9)
```

Reused (imported, unchanged): `src/gateway/spawn.ts` (`spawnClaudeSession`, `sessionExists`, `capturePane`, `injectPrompt`, `isBusy`, `waitForPrompt`, `Run`), `src/gateway/tail.ts` (`readNew`, `TailResult`), `src/gateway/render.ts` (`summarizeToolUse`), `src/gateway/sessions.ts` (`encodeWorkdir`).

---

### Task 1: Feasibility gate — isolated `ccacp` instance + stub plugins

**Purpose:** Prove the load-bearing unknowns BEFORE building: (a) a third-party plugin can call `registerAcpRuntimeBackend` and reach `getAcpSessionManager`; (b) `inbound_claim` claims a `!`-message; (c) the loader resolves imports reaching into `../../src/gateway/*`; (d) `@openclaw/slack` connects with our Squad tokens on an isolated profile. If any fails, STOP and escalate — the approach changes.

**Files:**
- Create: `plugins/acp-tmux/openclaw.plugin.json`, `plugins/acp-tmux/package.json`, `plugins/acp-tmux/index.ts`
- Create: `plugins/cc-commands/openclaw.plugin.json`, `plugins/cc-commands/package.json`, `plugins/cc-commands/index.ts`
- Create: `scripts/ccacp-setup.sh`

**Interfaces:**
- Produces: the `acp-tmux` backend id and `cc-commands` plugin id that Tasks 5–9 flesh out; the `ccacp` profile Tasks 8–9 configure.

- [ ] **Step 1: Read the real SDK types before writing anything.** Open and skim, confirming the cited shapes:
  - `~/.nvm/versions/node/v24.14.1/lib/node_modules/openclaw/dist/plugin-sdk/acp-runtime-backend.d.ts` (exports `registerAcpRuntimeBackend`, `unregisterAcpRuntimeBackend`; `AcpRuntimeBackend = {id, runtime, healthy?}`)
  - `.../dist/plugin-sdk/acp-runtime.d.ts` (exports `getAcpSessionManager`)
  - `.../dist/plugin-sdk/types.openclaw-CXiJ86ZN.d.ts:126-231` (`AcpRuntimeEvent`, `AcpRuntime`, `AcpRuntimeHandle`, `AcpRuntimeTurnInput`, `AcpRuntimeCapabilities`)
  - `.../dist/plugin-sdk/hook-types-Dik-Ur77.d.ts:197-223,529` (`inbound_claim` event + `{handled, reply}` result)
  - Confirm `openclaw` `package.json` `exports` lists `./plugin-sdk/acp-runtime-backend` and `./plugin-sdk/acp-runtime`.

- [ ] **Step 2: Stub `acp-tmux` plugin.** `plugins/acp-tmux/package.json`:

```json
{
  "name": "@squad/acp-tmux", "version": "0.0.1", "type": "module", "private": true,
  "main": "index.ts",
  "openclaw": { "extensions": ["./index.ts"], "compat": { "openclaw": ">=2026.6.0" } },
  "peerDependencies": { "openclaw": ">=2026.6.0" }
}
```

`plugins/acp-tmux/openclaw.plugin.json`:

```json
{
  "id": "acp-tmux", "name": "ACP tmux runtime",
  "contracts": ["service"], "activation": { "onStartup": true },
  "configSchema": {
    "type": "object",
    "properties": { "permissionMode": { "enum": ["approve-all", "normal"], "default": "normal" } }
  }
}
```

`plugins/acp-tmux/index.ts` (stub backend — echoes one event then done):

```ts
import { registerAcpRuntimeBackend, unregisterAcpRuntimeBackend } from "openclaw/plugin-sdk/acp-runtime-backend";
import { getAcpSessionManager } from "openclaw/plugin-sdk/acp-runtime";

const BACKEND_ID = "acp-tmux";

export default {
  id: "acp-tmux", name: "ACP tmux runtime",
  register(api: any) {
    api.registerService({
      id: "acp-tmux-runtime",
      async start(ctx: any) {
        void getAcpSessionManager(); // GATE: prove the trusted-tier import resolves at runtime
        registerAcpRuntimeBackend({
          id: BACKEND_ID,
          runtime: {
            async ensureSession(input: any) {
              return { sessionKey: input.sessionKey, backend: BACKEND_ID, runtimeSessionName: "stub", cwd: input.cwd };
            },
            async *runTurn(input: any) {
              yield { type: "text_delta", text: `echo: ${input.text}`, stream: "output", tag: "agent_message_chunk" };
              yield { type: "done", stopReason: "end_turn" };
            },
            async cancel() {},
            async close() {},
          },
        });
        ctx?.logger?.info?.("acp-tmux backend registered");
      },
      async stop() { unregisterAcpRuntimeBackend(BACKEND_ID); },
    });
  },
};
```

- [ ] **Step 3: Stub `cc-commands` plugin.** `plugins/cc-commands/package.json` (same shape, name `@squad/cc-commands`). `openclaw.plugin.json` (`id: "cc-commands"`, `contracts: ["hook"]`, `activation.onStartup: true`). `plugins/cc-commands/index.ts`:

```ts
export default {
  id: "cc-commands", name: "CC Commands",
  register(api: any) {
    api.on("inbound_claim", async (event: any) => {
      const text = String(event.content ?? "").trim();
      if (text === "!ping") return { handled: true, reply: { text: "pong (cc-commands live)" } };
      return; // not ours
    });
  },
};
```

- [ ] **Step 4: Bootstrap the isolated profile.** `scripts/ccacp-setup.sh` (idempotent; loads Squad tokens; NEVER writes `~/.openclaw`):

```bash
#!/usr/bin/env bash
set -euo pipefail
export PATH="$HOME/.nvm/versions/node/v24.14.1/bin:$PATH"
set -a; source ~/.squad/slack-gateway.env; set +a   # SLACK_BOT_TOKEN / SLACK_APP_TOKEN (Squad app)
PROFILE=ccacp
openclaw --profile "$PROFILE" setup --non-interactive || true   # creates ~/.openclaw-ccacp
openclaw --profile "$PROFILE" plugins install @openclaw/slack
openclaw --profile "$PROFILE" plugins install --link "$HOME/z2/squad/plugins/acp-tmux"
openclaw --profile "$PROFILE" plugins install --link "$HOME/z2/squad/plugins/cc-commands"
echo "profile ccacp bootstrapped; configure slack tokens + gateway.port=19789 next (Task 9)"
```

Run it: `bash scripts/ccacp-setup.sh`. Expected: `~/.openclaw-ccacp/` exists, three plugins installed, `~/.openclaw` untouched (verify: `git -C ~/.openclaw status` unaffected / mtime unchanged).

- [ ] **Step 5: Start the isolated gateway and verify the gate.** In a scratch terminal:

```bash
export PATH="$HOME/.nvm/versions/node/v24.14.1/bin:$PATH"
openclaw --profile ccacp plugins inspect acp-tmux --runtime --json   # expect loaded + service registered
openclaw --profile ccacp plugins inspect cc-commands --runtime --json
openclaw --profile ccacp gateway --port 19789 &   # start; watch logs for "acp-tmux backend registered"
```

Expected/GATE (all must pass): logs show `acp-tmux backend registered` (proves `registerAcpRuntimeBackend` + `getAcpSessionManager` imports resolve at runtime for a third-party plugin); `plugins inspect` shows both plugins loaded with no import/bundling error (proves the loader handles our TS entries). If either import throws `Cannot find module 'openclaw/plugin-sdk/...'` or a tier error → STOP, escalate (fallback: bundle the plugin, or vendor the manager access).

- [ ] **Step 6: Verify inbound_claim + Slack transport end-to-end (stub).** Configure the ccacp Slack account with the Squad tokens (interactive `openclaw --profile ccacp channels` or config patch), invite `@cc-gateway` to a test channel, send `!ping`. Expected: bot replies `pong (cc-commands live)` (proves inbound_claim claims and Slack transport works on the isolated profile). Then bind a conversation to the stub backend (`/acp spawn` or a bindings patch) and send a normal message; expect `echo: <msg>` (proves the backend runTurn streams through the gateway).

- [ ] **Step 7: Commit.**

```bash
cd ~/z2/squad
git add plugins/acp-tmux plugins/cc-commands scripts/ccacp-setup.sh
git commit -m "feat(acp-tmux): feasibility gate — isolated ccacp profile + stub backend/command plugins"
```

---

### Task 2: Transcript line → ACP event mapper (pure)

**Files:**
- Create: `plugins/acp-tmux/src/acp-types.ts`, `plugins/acp-tmux/src/events.ts`
- Test: `plugins/acp-tmux/test/events.test.ts`

**Interfaces:**
- Produces: `type AcpEvent` (mirror of the SDK union) and `mapTranscriptLine(line: unknown): AcpEvent[]`. Consumed by Task 6 (`runTurn`).

- [ ] **Step 1: Define the mirror types.** `plugins/acp-tmux/src/acp-types.ts`:

```ts
// Structural mirror of the SDK's AcpRuntimeEvent union (types.openclaw-CXiJ86ZN.d.ts:126-153),
// so pure mapping code is testable without importing the SDK. runtime.ts yields these as AcpRuntimeEvent.
export type AcpEvent =
  | { type: "text_delta"; text: string; stream?: "output" | "thought"; tag?: string }
  | { type: "status"; text: string; tag?: string; used?: number; size?: number }
  | { type: "tool_call"; text: string; tag?: string; toolCallId?: string; status?: string; title?: string }
  | { type: "done"; stopReason?: string }
  | { type: "error"; message: string; code?: string; detailCode?: string; retryable?: boolean };

export interface AcpHandleState { pane: string; transcriptPath: string; }
```

- [ ] **Step 2: Write the failing test.** `plugins/acp-tmux/test/events.test.ts`:

```ts
import { test, expect } from "bun:test";
import { mapTranscriptLine } from "../src/events.ts";

const L = (o: unknown) => JSON.stringify(o);

test("assistant text block → text_delta output", () => {
  const line = JSON.parse(L({ type: "assistant", message: { content: [{ type: "text", text: "hello" }] } }));
  expect(mapTranscriptLine(line)).toEqual([{ type: "text_delta", text: "hello", stream: "output", tag: "agent_message_chunk" }]);
});

test("assistant thinking block → text_delta thought", () => {
  const line = { type: "assistant", message: { content: [{ type: "thinking", thinking: "hmm" }] } };
  expect(mapTranscriptLine(line)).toEqual([{ type: "text_delta", text: "hmm", stream: "thought", tag: "agent_thought_chunk" }]);
});

test("assistant tool_use → tool_call in_progress keyed by id, with human title", () => {
  const line = { type: "assistant", message: { content: [{ type: "tool_use", id: "tu_1", name: "Bash", input: { description: "run tests" } }] } };
  expect(mapTranscriptLine(line)).toEqual([{ type: "tool_call", toolCallId: "tu_1", title: "Bash", text: "Bash: run tests", status: "in_progress", tag: "tool_call" }]);
});

test("user tool_result → tool_call completed keyed by the same id", () => {
  const line = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_1", content: "ok" }] } };
  expect(mapTranscriptLine(line)).toEqual([{ type: "tool_call", toolCallId: "tu_1", text: "ok", status: "completed", tag: "tool_call_update" }]);
});

test("user tool_result error → status error", () => {
  const line = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_2", is_error: true, content: "boom" }] } };
  expect(mapTranscriptLine(line)).toEqual([{ type: "tool_call", toolCallId: "tu_2", text: "boom", status: "error", tag: "tool_call_update" }]);
});

test("sidechain / non-object / meta lines → no events", () => {
  expect(mapTranscriptLine({ type: "assistant", isSidechain: true, message: { content: [{ type: "text", text: "x" }] } })).toEqual([]);
  expect(mapTranscriptLine(null)).toEqual([]);
  expect(mapTranscriptLine({ type: "summary" })).toEqual([]);
});
```

- [ ] **Step 2b: Run it — expect FAIL.** `cd ~/z2/squad && bun test plugins/acp-tmux/test/events.test.ts` → FAIL (`mapTranscriptLine` not defined).

- [ ] **Step 3: Implement.** `plugins/acp-tmux/src/events.ts`:

```ts
import { summarizeToolUse } from "../../../src/gateway/render.ts";
import type { AcpEvent } from "./acp-types.ts";

const flat = (s: string) => s.replace(/\s*\n\s*/g, " ").trim();
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…" : s);
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content.map((b) => (b && typeof b === "object" && (b as any).type === "text" ? String((b as any).text ?? "") : "")).join(" ");
  return "";
}

/** Claude Code transcript JSONL line → ACP events. Unknown/meta/sidechain → []. */
export function mapTranscriptLine(line: unknown): AcpEvent[] {
  if (!line || typeof line !== "object") return [];
  const l = line as any;
  if (l.isSidechain === true) return [];
  const content = l.message?.content;
  if (!Array.isArray(content)) return [];
  const out: AcpEvent[] = [];
  if (l.type === "assistant") {
    for (const b of content) {
      if (b?.type === "text" && typeof b.text === "string" && b.text.trim())
        out.push({ type: "text_delta", text: b.text, stream: "output", tag: "agent_message_chunk" });
      else if (b?.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim())
        out.push({ type: "text_delta", text: b.thinking, stream: "thought", tag: "agent_thought_chunk" });
      else if (b?.type === "tool_use" && typeof b.name === "string") {
        const sum = summarizeToolUse(b.name, b.input ?? {});
        out.push({ type: "tool_call", toolCallId: b.id, title: b.name, text: `${b.name}${sum ? `: ${sum}` : ""}`, status: "in_progress", tag: "tool_call" });
      }
    }
  } else if (l.type === "user") {
    for (const b of content) {
      if (b?.type === "tool_result")
        out.push({ type: "tool_call", toolCallId: b.tool_use_id, text: cut(flat(resultText(b.content)), 200), status: b.is_error === true ? "error" : "completed", tag: "tool_call_update" });
    }
  }
  return out;
}
```

- [ ] **Step 4: Run — expect PASS.** `bun test plugins/acp-tmux/test/events.test.ts` → all pass.

- [ ] **Step 5: Commit.** `git add plugins/acp-tmux/src plugins/acp-tmux/test/events.test.ts && git commit -m "feat(acp-tmux): transcript line → ACP event mapper"`

---

### Task 3: Session state + handle codec (pure)

**Files:**
- Create: `plugins/acp-tmux/src/session-state.ts`
- Test: `plugins/acp-tmux/test/session-state.test.ts`

**Interfaces:**
- Consumes: `AcpHandleState` from `acp-types.ts`.
- Produces: `encodeHandle(s: AcpHandleState): string`, `decodeHandle(runtimeSessionName: string): AcpHandleState | null`, and `class SessionStore` with `get(sessionKey)`, `init(sessionKey, {pane, transcriptPath})`, `setOffset(sessionKey, n)`, `offset(sessionKey)`, `drop(sessionKey)`. Consumed by Tasks 5 & 6.

- [ ] **Step 1: Write the failing test.** `plugins/acp-tmux/test/session-state.test.ts`:

```ts
import { test, expect } from "bun:test";
import { encodeHandle, decodeHandle, SessionStore } from "../src/session-state.ts";

test("handle encode/decode round-trips pane + transcriptPath", () => {
  const s = { pane: "%42", transcriptPath: "/home/u/.claude/projects/-w/abc.jsonl" };
  const enc = encodeHandle(s);
  expect(typeof enc).toBe("string");
  expect(decodeHandle(enc)).toEqual(s);
});

test("decode of garbage → null (never throws)", () => {
  expect(decodeHandle("not-base64!!")).toBeNull();
  expect(decodeHandle("")).toBeNull();
});

test("SessionStore tracks per-session offset", () => {
  const st = new SessionStore();
  st.init("agent:proj:main", { pane: "%1", transcriptPath: "/t.jsonl" });
  expect(st.offset("agent:proj:main")).toBe(0);
  st.setOffset("agent:proj:main", 128);
  expect(st.offset("agent:proj:main")).toBe(128);
  expect(st.get("agent:proj:main")!.pane).toBe("%1");
  st.drop("agent:proj:main");
  expect(st.get("agent:proj:main")).toBeUndefined();
});
```

- [ ] **Step 2: Run — expect FAIL.** `bun test plugins/acp-tmux/test/session-state.test.ts`.

- [ ] **Step 3: Implement.** `plugins/acp-tmux/src/session-state.ts`:

```ts
import type { AcpHandleState } from "./acp-types.ts";

export function encodeHandle(s: AcpHandleState): string {
  return Buffer.from(JSON.stringify(s), "utf8").toString("base64");
}
export function decodeHandle(runtimeSessionName: string): AcpHandleState | null {
  try {
    const o = JSON.parse(Buffer.from(runtimeSessionName, "base64").toString("utf8"));
    if (o && typeof o.pane === "string" && typeof o.transcriptPath === "string") return { pane: o.pane, transcriptPath: o.transcriptPath };
    return null;
  } catch { return null; }
}

interface Entry { pane: string; transcriptPath: string; offset: number; }
export class SessionStore {
  private m = new Map<string, Entry>();
  init(key: string, v: { pane: string; transcriptPath: string }) { this.m.set(key, { ...v, offset: 0 }); }
  get(key: string): Entry | undefined { return this.m.get(key); }
  offset(key: string): number { return this.m.get(key)?.offset ?? 0; }
  setOffset(key: string, n: number) { const e = this.m.get(key); if (e) e.offset = n; }
  drop(key: string) { this.m.delete(key); }
}

// Deterministic tmux session name for a given ACP sessionKey — shared by the runtime (spawn/target)
// and cc-commands (pane ops for !status/!keys/!mode), so neither needs to look up a handle.
export function tmuxSessionName(sessionKey: string): string {
  return "cc_" + sessionKey.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 60);
}
```

Add to `plugins/acp-tmux/test/session-state.test.ts`:

```ts
import { tmuxSessionName } from "../src/session-state.ts";
test("tmuxSessionName is deterministic and tmux-safe", () => {
  expect(tmuxSessionName("agent:proj:main")).toBe("cc_agent_proj_main");
  expect(tmuxSessionName("agent:proj:main")).toBe(tmuxSessionName("agent:proj:main"));
});
```

- [ ] **Step 4: Run — expect PASS.** `bun test plugins/acp-tmux/test/session-state.test.ts`.

- [ ] **Step 5: Commit.** `git commit -am "feat(acp-tmux): session state + handle codec"`

---

### Task 4: Permission policy (mode file + PreToolUse hook)

**Files:**
- Create: `plugins/acp-tmux/src/policy.ts`, `plugins/acp-tmux/hooks/acp-approve.sh`
- Test: `plugins/acp-tmux/test/policy.test.ts`

**Interfaces:**
- Produces: `modeDir(stateDir)`, `writeMode(stateDir, sessionKey, mode: "auto"|"normal")`, `readMode(stateDir, sessionKey): "auto"|"normal"`. Consumed by Task 5 (`setMode`) and the hook.

- [ ] **Step 1: Write the failing test.** `plugins/acp-tmux/test/policy.test.ts`:

```ts
import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeMode, readMode } from "../src/policy.ts";

test("mode defaults to normal, round-trips auto, keyed by sessionKey", () => {
  const dir = mkdtempSync(join(tmpdir(), "acp-pol-"));
  expect(readMode(dir, "agent:proj:main")).toBe("normal"); // default when unset
  writeMode(dir, "agent:proj:main", "auto");
  expect(readMode(dir, "agent:proj:main")).toBe("auto");
  expect(readMode(dir, "agent:other:main")).toBe("normal"); // isolation per session
  writeMode(dir, "agent:proj:main", "normal");
  expect(readMode(dir, "agent:proj:main")).toBe("normal");
});
```

- [ ] **Step 2: Run — expect FAIL.**

- [ ] **Step 3: Implement.** `plugins/acp-tmux/src/policy.ts`:

```ts
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

export type Mode = "auto" | "normal";
export const modeDir = (stateDir: string) => join(stateDir, "acp-tmux", "modes");
const fileFor = (stateDir: string, sessionKey: string) =>
  join(modeDir(stateDir), createHash("sha1").update(sessionKey).digest("hex") + ".mode");

export function writeMode(stateDir: string, sessionKey: string, mode: Mode): void {
  mkdirSync(modeDir(stateDir), { recursive: true });
  writeFileSync(fileFor(stateDir, sessionKey), mode, "utf8");
}
export function readMode(stateDir: string, sessionKey: string): Mode {
  try { return readFileSync(fileFor(stateDir, sessionKey), "utf8").trim() === "auto" ? "auto" : "normal"; }
  catch { return "normal"; }
}
```

- [ ] **Step 4: The PreToolUse hook.** `plugins/acp-tmux/hooks/acp-approve.sh` (reads the mode file for its session; `auto` → allow, `normal` → pass-through so Claude Code applies its own in-pane permission handling):

```bash
#!/bin/sh
# PreToolUse hook for ccacp-spawned claude panes. Fires only when ACP_TMUX_SESSION_KEY is set
# (the acp-tmux backend exports it into the pane env). Reads the per-session mode file written by
# setMode; "auto" → allow, anything else → no decision (Claude Code's own prompt applies in-pane).
[ -z "$ACP_TMUX_SESSION_KEY" ] && exit 0
DIR="${OPENCLAW_STATE_DIR:-$HOME/.openclaw-ccacp}/acp-tmux/modes"
KEY_HASH=$(printf '%s' "$ACP_TMUX_SESSION_KEY" | shasum | cut -d' ' -f1)
MODE=$(cat "$DIR/$KEY_HASH.mode" 2>/dev/null)
[ "$MODE" = "auto" ] && printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}\n'
exit 0
```

- [ ] **Step 5: Run — expect PASS.** `bun test plugins/acp-tmux/test/policy.test.ts`. Then `chmod +x plugins/acp-tmux/hooks/acp-approve.sh`.

- [ ] **Step 6: Commit.** `git add plugins/acp-tmux/src/policy.ts plugins/acp-tmux/hooks/acp-approve.sh plugins/acp-tmux/test/policy.test.ts && git commit -m "feat(acp-tmux): per-session permission mode file + PreToolUse hook"`

---

### Task 5: acp-tmux runtime lifecycle (ensureSession / cancel / close / setMode / getCapabilities)

**Files:**
- Create: `plugins/acp-tmux/src/runtime.ts`
- Test: `plugins/acp-tmux/test/runtime-lifecycle.test.ts`

**Interfaces:**
- Consumes: `SessionStore`, `encodeHandle`/`decodeHandle` (Task 3); `writeMode` (Task 4); `spawnClaudeSession`, `sessionExists`, `capturePane`, `waitForPrompt`, `Run` from `src/gateway/spawn.ts`; `encodeWorkdir` from `src/gateway/sessions.ts`.
- Produces: `buildRuntime(deps: RuntimeDeps): AcpRuntimeLike` where `RuntimeDeps = { run: Run; home: string; stateDir: string; sleep(ms:number):Promise<void>; promptTimeoutMs: number; findTranscript(workdir:string, sessionName:string): string }` and `AcpRuntimeLike` has `ensureSession`, `runTurn` (Task 6), `cancel`, `close`, `setMode`, `getCapabilities`. Consumed by Task 7 (plugin entry) — the object is passed to `registerAcpRuntimeBackend({ id:"acp-tmux", runtime })`.

- [ ] **Step 1: Write the failing test.** `plugins/acp-tmux/test/runtime-lifecycle.test.ts`:

```ts
import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Run } from "../../../src/pty.ts";
import { buildRuntime } from "../src/runtime.ts";
import { decodeHandle } from "../src/session-state.ts";
import { readMode } from "../src/policy.ts";

function harness() {
  const calls: string[][] = [];
  let up = false;
  const run: Run = (a) => {
    calls.push(a);
    if (a[0] === "has-session") return { stdout: "", exitCode: up ? 0 : 1 };
    if (a[0] === "new-session") { up = true; return { stdout: "", exitCode: 0 }; }
    if (a[0] === "list-panes") return { stdout: "%7\n", exitCode: 0 };
    if (a[0] === "capture-pane") return { stdout: "welcome\n❯ \n", exitCode: 0 }; // idle box
    return { stdout: "", exitCode: 0 };
  };
  const stateDir = mkdtempSync(join(tmpdir(), "acp-rt-"));
  const rt = buildRuntime({
    run, home: "/home/u", stateDir, sleep: async () => {}, promptTimeoutMs: 1000,
    findTranscript: () => join(stateDir, "t.jsonl"),
  });
  writeFileSync(join(stateDir, "t.jsonl"), "");
  return { rt, calls, stateDir };
}

test("ensureSession spawns a tmux claude pane and returns a decodable handle", async () => {
  const { rt, calls } = harness();
  const h = await rt.ensureSession({ sessionKey: "agent:proj:main", agent: "claude", mode: "persistent", cwd: "/w/proj" });
  expect(h.backend).toBe("acp-tmux");
  expect(h.sessionKey).toBe("agent:proj:main");
  expect(calls.some((c) => c[0] === "new-session")).toBe(true);
  expect(decodeHandle(h.runtimeSessionName)).not.toBeNull(); // carries pane + transcriptPath
});

test("ensureSession with resumeSessionId passes --resume to claude", async () => {
  const { rt, calls } = harness();
  await rt.ensureSession({ sessionKey: "agent:proj:main", agent: "claude", mode: "persistent", cwd: "/w/proj", resumeSessionId: "prev-uuid" });
  const spawn = calls.find((c) => c[0] === "new-session")!;
  expect(spawn.join(" ")).toContain("--resume prev-uuid");
});

test("cancel sends Escape to the pane", async () => {
  const { rt, calls } = harness();
  const h = await rt.ensureSession({ sessionKey: "s", agent: "claude", mode: "persistent", cwd: "/w/proj" });
  await rt.cancel({ handle: h, reason: "user" });
  expect(calls.at(-1)).toEqual(["send-keys", "-t", "%7", "Escape"]);
});

test("setMode writes the session's permission mode file and returns a current_mode_update capability", async () => {
  const { rt, stateDir } = harness();
  const h = await rt.ensureSession({ sessionKey: "agent:proj:main", agent: "claude", mode: "persistent", cwd: "/w/proj" });
  await rt.setMode({ handle: h, mode: "auto" });
  expect(readMode(stateDir, "agent:proj:main")).toBe("auto");
  expect(rt.getCapabilities().modes).toContain("auto");
});

test("close with discardPersistentState kills the pane", async () => {
  const { rt, calls } = harness();
  const h = await rt.ensureSession({ sessionKey: "s", agent: "claude", mode: "persistent", cwd: "/w/proj" });
  await rt.close({ handle: h, reason: "done", discardPersistentState: true });
  expect(calls.some((c) => c[0] === "kill-session")).toBe(true);
});
```

- [ ] **Step 2: Run — expect FAIL.**

- [ ] **Step 3: Implement lifecycle (runTurn stubbed for now).** `plugins/acp-tmux/src/runtime.ts`:

```ts
import type { Run } from "../../../src/pty.ts";
import { spawnClaudeSession, sessionExists, capturePane, resolvePane, waitForPrompt } from "../../../src/gateway/spawn.ts";
import { SessionStore, encodeHandle, decodeHandle, tmuxSessionName } from "./session-state.ts";
import { writeMode } from "./policy.ts";
import type { AcpEvent } from "./acp-types.ts";

export interface RuntimeDeps {
  run: Run; home: string; stateDir: string;
  sleep(ms: number): Promise<void>; promptTimeoutMs: number;
  findTranscript(workdir: string, sessionName: string): string;
}
export interface EnsureInput { sessionKey: string; agent: string; mode: "persistent" | "oneshot"; cwd?: string; resumeSessionId?: string; env?: Record<string, string>; }
export interface Handle { sessionKey: string; backend: string; runtimeSessionName: string; cwd?: string; }

const BACKEND_ID = "acp-tmux";

export function buildRuntime(deps: RuntimeDeps) {
  const store = new SessionStore();

  async function ensureSession(input: EnsureInput): Promise<Handle> {
    const sess = tmuxSessionName(input.sessionKey);
    const args = input.resumeSessionId ? ["--resume", input.resumeSessionId] : [];
    if (!sessionExists(deps.run, sess)) {
      // Mark the pane so the PreToolUse hook fires only here (Task 4), carrying the session key.
      deps.run(["new-session", "-d", "-s", sess, "-c", input.cwd ?? deps.home, "-e", `ACP_TMUX_SESSION_KEY=${input.sessionKey}`, "claude", ...args]);
    }
    const pane = resolvePane(deps.run, sess);
    const transcriptPath = deps.findTranscript(input.cwd ?? deps.home, sess);
    store.init(input.sessionKey, { pane, transcriptPath });
    return { sessionKey: input.sessionKey, backend: BACKEND_ID, runtimeSessionName: encodeHandle({ pane, transcriptPath }), cwd: input.cwd };
  }

  async function cancel(input: { handle: Handle; reason?: string }): Promise<void> {
    const st = decodeHandle(input.handle.runtimeSessionName); if (!st) return;
    deps.run(["send-keys", "-t", st.pane, "Escape"]);
  }

  async function close(input: { handle: Handle; reason: string; discardPersistentState?: boolean }): Promise<void> {
    store.drop(input.handle.sessionKey);
    if (input.discardPersistentState) deps.run(["kill-session", "-t", `=${tmuxSessionName(input.handle.sessionKey)}`]);
  }

  async function setMode(input: { handle: Handle; mode: string }): Promise<void> {
    writeMode(deps.stateDir, input.handle.sessionKey, input.mode === "auto" ? "auto" : "normal");
  }

  function getCapabilities() { return { modes: ["normal", "auto"], controls: ["set_mode"] }; }

  async function* runTurn(_input: { handle: Handle; text: string; requestId: string; signal?: AbortSignal }): AsyncIterable<AcpEvent> {
    yield { type: "done", stopReason: "end_turn" }; // Task 6 replaces this
  }

  return { ensureSession, runTurn, cancel, close, setMode, getCapabilities, _store: store };
}
```

Note: `spawnClaudeSession` from `spawn.ts` hard-codes the `SLACK_GATEWAY_SESSION` marker, so `ensureSession` calls `new-session` directly (above) to set the `ACP_TMUX_SESSION_KEY` marker instead. `resolvePane`/`sessionExists`/`capturePane`/`waitForPrompt` are reused unchanged.

- [ ] **Step 4: Run — expect PASS.** `bun test plugins/acp-tmux/test/runtime-lifecycle.test.ts`.

- [ ] **Step 5: Commit.** `git add plugins/acp-tmux/src/runtime.ts plugins/acp-tmux/test/runtime-lifecycle.test.ts && git commit -m "feat(acp-tmux): runtime lifecycle (ensureSession/cancel/close/setMode/getCapabilities)"`

---

### Task 6: acp-tmux runTurn — inject, tail, stream events, terminal done

**Files:**
- Modify: `plugins/acp-tmux/src/runtime.ts` (replace the `runTurn` stub)
- Test: `plugins/acp-tmux/test/runtime-runturn.test.ts`

**Interfaces:**
- Consumes: `injectPrompt`, `capturePane`, `isBusy` from `src/gateway/spawn.ts`; `readNew` from `src/gateway/tail.ts`; `mapTranscriptLine` (Task 2); `SessionStore` offset (Task 3).
- Produces: a `runTurn` that yields `AcpEvent`s and a terminal `done`. Consumed by Task 7.

**Turn-completion rule:** after injecting, poll the pane + tail the transcript. Emit mapped events as new lines arrive. Consider the turn done once the pane has been observed busy at least once and is now idle (`!isBusy`) for `IDLE_CONFIRMATIONS` consecutive polls with no new transcript lines — then yield `{type:"done"}`. If `input.signal` aborts, yield `{type:"done", stopReason:"cancelled"}`. Hard ceiling `maxPolls` → yield `{type:"error"}` then a `done`.

- [ ] **Step 1: Write the failing test.** `plugins/acp-tmux/test/runtime-runturn.test.ts`:

```ts
import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Run } from "../../../src/pty.ts";
import { buildRuntime } from "../src/runtime.ts";

// Drives a scripted pane: busy for `busyPolls` capture calls, then idle. Records send-keys text.
function harness(transcript: string, opts: { busyPolls: number }) {
  let captures = 0; const submitted: string[] = []; let box = "";
  const run: Run = (a) => {
    if (a[0] === "has-session") return { stdout: "", exitCode: 0 };
    if (a[0] === "list-panes") return { stdout: "%7\n", exitCode: 0 };
    if (a[0] === "send-keys") {
      const rest = a.slice(1);
      if (rest.includes("C-u")) box = "";
      else if (rest.includes("--")) box = rest[rest.indexOf("--") + 1] ?? "";
      else if (rest.includes("Enter")) { if (box) submitted.push(box); box = ""; }
      return { stdout: "", exitCode: 0 };
    }
    if (a[0] === "capture-pane") { captures++; return { stdout: captures <= opts.busyPolls ? `w\n❯ ${box}\n  esc to interrupt\n` : `w\n❯ ${box}\n`, exitCode: 0 }; }
    return { stdout: "", exitCode: 0 };
  };
  const rt = buildRuntime({ run, home: "/home/u", stateDir: mkdtempSync(join(tmpdir(), "acp-rt2-")), sleep: async () => {}, promptTimeoutMs: 1000, findTranscript: () => transcript });
  return { rt, submitted };
}

test("runTurn injects the prompt, streams mapped events, and ends with a terminal done", async () => {
  const t = join(mkdtempSync(join(tmpdir(), "acp-tx-")), "t.jsonl"); writeFileSync(t, "");
  const { rt, submitted } = harness(t, { busyPolls: 1 });
  const h = await rt.ensureSession({ sessionKey: "s", agent: "claude", mode: "persistent", cwd: "/w/proj" });
  // simulate claude writing its reply to the transcript after the prompt is injected
  appendFileSync(t, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "All green." }] } }) + "\n");
  const events: any[] = [];
  for await (const e of rt.runTurn({ handle: h, text: "run the tests", requestId: "r1" })) events.push(e);
  expect(submitted).toEqual(["run the tests"]);                       // prompt injected
  expect(events.some((e) => e.type === "text_delta" && e.text === "All green.")).toBe(true); // streamed
  expect(events.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });                    // terminal
});

test("runTurn aborts on signal with a cancelled done", async () => {
  const t = join(mkdtempSync(join(tmpdir(), "acp-tx2-")), "t.jsonl"); writeFileSync(t, "");
  const { rt } = harness(t, { busyPolls: 99 });                       // stays busy
  const h = await rt.ensureSession({ sessionKey: "s", agent: "claude", mode: "persistent", cwd: "/w/proj" });
  const ac = new AbortController();
  const it = rt.runTurn({ handle: h, text: "long", requestId: "r2", signal: ac.signal });
  const events: any[] = [];
  const p = (async () => { for await (const e of it) events.push(e); })();
  ac.abort(); await p;
  expect(events.at(-1)).toEqual({ type: "done", stopReason: "cancelled" });
});
```

- [ ] **Step 2: Run — expect FAIL.**

- [ ] **Step 3: Implement `runTurn`** — replace the stub in `runtime.ts` and add imports at the top:

```ts
// add to imports:
import { injectPrompt, capturePane, isBusy } from "../../../src/gateway/spawn.ts";
import { readNew } from "../../../src/gateway/tail.ts";
import { mapTranscriptLine } from "./events.ts";

// tuning
const IDLE_CONFIRMATIONS = 2;
const MAX_POLLS = 4000;
```

Replace `runTurn` with:

```ts
  async function* runTurn(input: { handle: Handle; text: string; requestId: string; signal?: AbortSignal }): AsyncIterable<AcpEvent> {
    const st = decodeHandle(input.handle.runtimeSessionName);
    if (!st) { yield { type: "error", message: "no session handle" }; yield { type: "done", stopReason: "failed" }; return; }
    const key = input.handle.sessionKey;
    if (!store.get(key)) store.init(key, { pane: st.pane, transcriptPath: st.transcriptPath }); // rehydrate after restart

    // Inject the prompt (reuses spawn.ts's robust type+submit; target by the deterministic session name).
    if (!(await injectPrompt(deps.run, tmuxSessionName(key), input.text, deps.sleep))) {
      yield { type: "error", message: "could not submit prompt to pane" }; yield { type: "done", stopReason: "failed" }; return;
    }

    let sawBusy = false, idle = 0, polls = 0;
    while (polls++ < MAX_POLLS) {
      if (input.signal?.aborted) { yield { type: "done", stopReason: "cancelled" }; return; }
      // 1) drain any new transcript lines
      const r = await readNew(st.transcriptPath, store.offset(key));
      if (r.lines.length) { for (const line of r.lines) for (const ev of mapTranscriptLine(line)) yield ev; store.setOffset(key, r.offset); }
      // 2) pane busy-state edge → done detection
      const busy = isBusy(capturePane(deps.run, st.pane));
      if (busy) { sawBusy = true; idle = 0; }
      else if (r.lines.length === 0) { idle++; if (sawBusy && idle >= IDLE_CONFIRMATIONS) { yield { type: "done", stopReason: "end_turn" }; return; } }
      else idle = 0;
      await deps.sleep(150);
    }
    yield { type: "error", message: "turn exceeded max polls", code: "ACP_TMUX_TIMEOUT" };
    yield { type: "done", stopReason: "failed" };
  }
```

`injectPrompt` and `readNew`/`isBusy` all target by the deterministic `tmuxSessionName(key)` /
`st.pane`; no pane→session lookup is needed (the harness `run` already answers `capture-pane`/
`send-keys` for both the session name and `%7`).

- [ ] **Step 4: Run — expect PASS.** `bun test plugins/acp-tmux/test/runtime-runturn.test.ts`.

- [ ] **Step 5: Commit.** `git commit -am "feat(acp-tmux): runTurn — inject + tail + stream events + terminal done"`

---

### Task 7: Register the real runtime + install the PreToolUse hook (integration)

**Files:**
- Modify: `plugins/acp-tmux/index.ts` (replace the Task-1 stub with the real `buildRuntime`)
- Modify: `plugins/acp-tmux/openclaw.plugin.json` (declare the hook if OpenClaw manages CC hooks; else document manual install)

**Interfaces:**
- Consumes: `buildRuntime` (Task 5/6); the gateway's `stateDir`/config from the plugin `ctx`.
- Produces: a live `acp-tmux` backend wired to real tmux; the `setMode`/`getCapabilities`/`runTurn` reachable by the gateway and `cc-commands`.

- [ ] **Step 1: Wire the real runtime.** Replace `plugins/acp-tmux/index.ts` body's `register(...)` to construct deps from `ctx` and pass the real runtime:

```ts
import { registerAcpRuntimeBackend, unregisterAcpRuntimeBackend } from "openclaw/plugin-sdk/acp-runtime-backend";
import { getAcpSessionManager } from "openclaw/plugin-sdk/acp-runtime";
import { homedir } from "node:os";
import { tmuxRun } from "../../src/gateway/spawn.ts";
import { encodeWorkdir } from "../../src/gateway/sessions.ts";
import { buildRuntime } from "./src/runtime.ts";

const BACKEND_ID = "acp-tmux";
// Resolve the newest transcript for a spawned session's cwd (Claude Code writes ~/.claude/projects/<enc>/<uuid>.jsonl).
function findTranscript(home: string) {
  return (workdir: string, _sessionName: string): string => {
    const dir = `${home}/.claude/projects/${encodeWorkdir(workdir)}`;
    try {
      const { readdirSync, statSync } = require("node:fs");
      const f = readdirSync(dir).filter((n: string) => n.endsWith(".jsonl"))
        .map((n: string) => ({ n, m: statSync(`${dir}/${n}`).mtimeMs })).sort((a: any, b: any) => b.m - a.m)[0];
      return f ? `${dir}/${f.n}` : `${dir}/pending.jsonl`;
    } catch { return `${dir}/pending.jsonl`; }
  };
}

export default {
  id: "acp-tmux", name: "ACP tmux runtime",
  register(api: any) {
    const home = process.env.HOME ?? homedir();
    const stateDir = process.env.OPENCLAW_STATE_DIR ?? `${home}/.openclaw-ccacp`;
    const runtime = buildRuntime({ run: tmuxRun, home, stateDir, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), promptTimeoutMs: 90_000, findTranscript: findTranscript(home) });
    api.registerService({
      id: "acp-tmux-runtime",
      async start(ctx: any) { void getAcpSessionManager(); registerAcpRuntimeBackend({ id: BACKEND_ID, runtime }); ctx?.logger?.info?.("acp-tmux backend live"); },
      async stop() { unregisterAcpRuntimeBackend(BACKEND_ID); },
    });
  },
};
```

- [ ] **Step 2: Install the PreToolUse hook for ccacp claude panes.** Add to `~/.claude/settings.json` a PreToolUse hook pointing at `plugins/acp-tmux/hooks/acp-approve.sh` (self-skips unless `ACP_TMUX_SESSION_KEY` is set, so it never affects other claude sessions — same gating discipline as the current gateway's `SLACK_GATEWAY_SESSION`). Document this in Task 9's usage doc.

- [ ] **Step 3: Rebuild + reload the plugin.** `openclaw --profile ccacp plugins install --link ~/z2/squad/plugins/acp-tmux` then restart the ccacp gateway. Verify: `openclaw --profile ccacp` → `/acp doctor` reports the `acp-tmux` backend healthy; a real DM message spawns a `tmux` session (`tmux ls` shows `cc_*`), and `tmux attach -t <name>` shows the live claude pane. `!auto on` then a tool-using prompt runs without an in-pane prompt (mode file = auto).

- [ ] **Step 4: Commit.** `git commit -am "feat(acp-tmux): wire the real tmux runtime + PreToolUse mode hook"`

---

### Task 8: cc-commands — parse and route `!`-commands

**Files:**
- Create: `plugins/cc-commands/src/commands.ts`
- Modify: `plugins/cc-commands/index.ts`
- Test: `plugins/cc-commands/test/commands.test.ts`

**Interfaces:**
- Consumes (at runtime, in index.ts): `getAcpSessionManager()` from `openclaw/plugin-sdk/acp-runtime`; `tmuxRun` + `capturePane` from `src/gateway/spawn.ts`.
- Produces: `parseCommand(text): { cmd: string; args: string[] } | null` and `routeCommand(parsed, ctx: CmdCtx): Promise<CmdOutcome>` where `CmdCtx = { sessionKey: string; manager: ManagerLike; pane: PaneOps }`, `ManagerLike = { cancelSession, setSessionRuntimeMode, initializeSession, closeSession }` (subset of `AcpSessionManager`), `PaneOps = { snapshot(): string; keys(ks: string[]): void }`, `CmdOutcome = { reply: string }`.

- [ ] **Step 1: Write the failing test.** `plugins/cc-commands/test/commands.test.ts`:

```ts
import { test, expect } from "bun:test";
import { parseCommand, routeCommand } from "../src/commands.ts";

function ctx() {
  const calls: string[] = [];
  const manager = {
    async cancelSession(a: any) { calls.push(`cancel:${a.sessionKey}`); },
    async setSessionRuntimeMode(a: any) { calls.push(`mode:${a.runtimeMode}`); },
    async initializeSession(a: any) { calls.push(`init:${a.resumeSessionId ?? "fresh"}`); },
    async closeSession(a: any) { calls.push(`close:${a.discardPersistentState ? "discard" : "keep"}`); },
  };
  const pane = { snapshot: () => "PANE-SNAP", keys: (ks: string[]) => calls.push(`keys:${ks.join(",")}`) };
  return { calls, c: { sessionKey: "agent:proj:main", manager, pane } };
}

test("parseCommand extracts cmd + args only for ! prefix", () => {
  expect(parseCommand("!history 3")).toEqual({ cmd: "history", args: ["3"] });
  expect(parseCommand("  !stop ")).toEqual({ cmd: "stop", args: [] });
  expect(parseCommand("hello")).toBeNull();
});

test("!help replies with the command list, no manager calls", async () => {
  const { calls, c } = ctx();
  const r = await routeCommand({ cmd: "help", args: [] }, c);
  expect(r.reply).toContain("!auto");
  expect(calls).toEqual([]);
});

test("!stop cancels the session", async () => {
  const { calls, c } = ctx();
  await routeCommand({ cmd: "stop", args: [] }, c);
  expect(calls).toContain("cancel:agent:proj:main");
});

test("!auto on sets runtime mode auto; !auto off sets normal", async () => {
  const { calls, c } = ctx();
  await routeCommand({ cmd: "auto", args: ["on"] }, c);
  await routeCommand({ cmd: "auto", args: ["off"] }, c);
  expect(calls).toEqual(["mode:auto", "mode:normal"]);
});

test("!new discards state then re-initializes fresh", async () => {
  const { calls, c } = ctx();
  await routeCommand({ cmd: "new", args: [] }, c);
  expect(calls).toEqual(["close:discard", "init:fresh"]);
});

test("!status returns the pane snapshot", async () => {
  const { c } = ctx();
  const r = await routeCommand({ cmd: "status", args: [] }, c);
  expect(r.reply).toContain("PANE-SNAP");
});

test("!keys forwards raw keys to the pane", async () => {
  const { calls, c } = ctx();
  await routeCommand({ cmd: "keys", args: ["Down", "Enter"] }, c);
  expect(calls).toContain("keys:Down,Enter");
});

test("unknown command replies with a hint", async () => {
  const { c } = ctx();
  const r = await routeCommand({ cmd: "frobnicate", args: [] }, c);
  expect(r.reply).toContain("unknown");
});
```

- [ ] **Step 2: Run — expect FAIL.**

- [ ] **Step 3: Implement.** `plugins/cc-commands/src/commands.ts`:

```ts
export interface ManagerLike {
  cancelSession(a: { sessionKey: string; reason?: string }): Promise<void>;
  setSessionRuntimeMode(a: { sessionKey: string; runtimeMode: string }): Promise<void>;
  initializeSession(a: { sessionKey: string; resumeSessionId?: string }): Promise<void>;
  closeSession(a: { sessionKey: string; discardPersistentState?: boolean; reason?: string }): Promise<void>;
}
export interface PaneOps { snapshot(): string; keys(ks: string[]): void; }
export interface CmdCtx { sessionKey: string; manager: ManagerLike; pane: PaneOps; }
export interface CmdOutcome { reply: string; }

const HELP = ["*acp-tmux commands*", "`!help` — this list", "`!auto on|off` — tool auto-approve (ACP mode)",
  "`!stop` — interrupt the current turn", "`!new` — start a fresh session", "`!resume <id>` — resume a session",
  "`!status` — pane snapshot", "`!keys <k>…` — raw tmux keys", "`!mode` — cycle permission mode (Shift+Tab)"].join("\n");

export function parseCommand(text: string): { cmd: string; args: string[] } | null {
  const t = text.trim();
  if (!t.startsWith("!")) return null;
  const [cmd, ...args] = t.slice(1).trim().split(/\s+/);
  return { cmd: (cmd ?? "").toLowerCase(), args };
}

export async function routeCommand(p: { cmd: string; args: string[] }, c: CmdCtx): Promise<CmdOutcome> {
  const { sessionKey, manager, pane } = c;
  switch (p.cmd) {
    case "help": case "": return { reply: HELP };
    case "stop": case "esc": await manager.cancelSession({ sessionKey, reason: "user" }); return { reply: "⏹ interrupted" };
    case "auto": {
      const on = /^(on|yes|1|true)$/i.test(p.args[0] ?? "on");
      await manager.setSessionRuntimeMode({ sessionKey, runtimeMode: on ? "auto" : "normal" });
      return { reply: on ? "✅ auto-approve ON" : "🔐 auto-approve OFF" };
    }
    case "new": await manager.closeSession({ sessionKey, discardPersistentState: true, reason: "new" }); await manager.initializeSession({ sessionKey }); return { reply: "🆕 fresh session" };
    case "resume": {
      if (!p.args[0]) return { reply: "usage: `!resume <sessionId>`" };
      await manager.initializeSession({ sessionKey, resumeSessionId: p.args[0] });
      return { reply: `▶️ resumed ${p.args[0]}` };
    }
    case "status": return { reply: "🖥 pane:\n```\n" + pane.snapshot() + "\n```" };
    case "keys": if (!p.args.length) return { reply: "usage: `!keys <key> …`" }; pane.keys(p.args); return { reply: `⌨️ sent: ${p.args.join(" ")}` };
    case "mode": pane.keys(["BTab"]); return { reply: "🔀 mode toggled (Shift+Tab)" };
    default: return { reply: `⚠️ unknown command \`!${p.cmd}\` — try \`!help\`` };
  }
}
```

- [ ] **Step 4: Run — expect PASS.** `bun test plugins/cc-commands/test/commands.test.ts`.

- [ ] **Step 5: Wire index.ts to the SDK.** Replace `plugins/cc-commands/index.ts` so `inbound_claim` parses, resolves the pane from the backend handle (via `getAcpSessionManager()`), and calls `routeCommand`:

```ts
import { getAcpSessionManager } from "openclaw/plugin-sdk/acp-runtime";
import { tmuxRun, capturePane } from "../../src/gateway/spawn.ts";
import { tmuxSessionName } from "../acp-tmux/src/session-state.ts";
import { parseCommand, routeCommand } from "./src/commands.ts";

export default {
  id: "cc-commands", name: "CC Commands",
  register(api: any) {
    api.on("inbound_claim", async (event: any) => {
      const parsed = parseCommand(String(event.content ?? ""));
      if (!parsed) return; // not a command → normal routing
      const sessionKey: string = event.sessionKey;
      const manager: any = getAcpSessionManager();
      const sess = tmuxSessionName(sessionKey); // deterministic pane target — no handle lookup needed
      // The manager subset needs the cfg the gateway holds; pass it via manager.cfg or the ctx.
      const m = {
        cancelSession: (a: any) => manager.cancelSession({ cfg: manager.cfg, ...a }),
        setSessionRuntimeMode: (a: any) => manager.setSessionRuntimeMode({ cfg: manager.cfg, ...a }),
        initializeSession: (a: any) => manager.initializeSession({ cfg: manager.cfg, agent: "claude", mode: "persistent", ...a }),
        closeSession: (a: any) => manager.closeSession({ cfg: manager.cfg, ...a }),
      };
      const pane = {
        snapshot: () => capturePane(tmuxRun, sess).split("\n").slice(-30).join("\n").slice(-3000),
        keys: (ks: string[]) => { tmuxRun(["send-keys", "-t", sess, ...ks]); },
      };
      const outcome = await routeCommand(parsed, { sessionKey, manager: m, pane });
      return { handled: true, reply: { text: outcome.reply } };
    });
  },
};
```

Note: the exact `manager` method names and required `cfg`/`agent` params are per the source finding
(`manager.core-Bl5jfuCL.d.ts:147-199` — every call takes `{ cfg, sessionKey, … }`); confirm against
the installed `.d.ts` when wiring and adjust the thin `m` adapter if a name/param differs. The pure
`routeCommand` (Task 8 tests) is unaffected — it only sees the `ManagerLike` subset.

- [ ] **Step 6: Commit.** `git add plugins/cc-commands && git commit -m "feat(cc-commands): parse + route !-commands via getAcpSessionManager"`

---

### Task 9: Config, service, docs, end-to-end smoke

**Files:**
- Create: `docs/usage-acp-tmux.md`, `~/Library/LaunchAgents/com.squad.ccacp.plist`, `~/.openclaw-ccacp/ccacp-launchd.sh`
- Modify: `scripts/ccacp-setup.sh` (finalize config patch)

**Interfaces:**
- Consumes: everything above.
- Produces: a running launchd `ccacp` gateway bound to Slack, routing to `acp-tmux`.

- [ ] **Step 1: Config patch for agents + bindings + default backend.** Append to `scripts/ccacp-setup.sh` a `config patch` writing (into `~/.openclaw-ccacp/openclaw.json` via `openclaw --profile ccacp config patch --file -`):

```json5
{
  gateway: { port: 19789 },
  acp: { enabled: true, backend: "acp-tmux" },
  agents: { list: [
    { id: "squad", runtime: { type: "acp", acp: { backend: "acp-tmux", agent: "claude", cwd: "~/z2/squad", mode: "persistent" } } },
    { id: "meta-harness", runtime: { type: "acp", acp: { backend: "acp-tmux", agent: "claude", cwd: "~/z2/meta-harness", mode: "persistent" } } }
  ]},
  bindings: [
    { type: "acp", agentId: "squad", match: { channel: "slack", peer: { kind: "channel", id: "<#cc-squad id>" } }, acp: { backend: "acp-tmux" } }
  ]
}
```

Resolve the channel id with `openclaw --profile ccacp channels status`. Document that DM/assistant-thread routing uses the default backend when unbound.

- [ ] **Step 2: launchd unit.** `~/.openclaw-ccacp/ccacp-launchd.sh` sets `PATH`, `OPENCLAW_STATE_DIR=$HOME/.openclaw-ccacp`, sources `~/.squad/slack-gateway.env`, `exec openclaw --profile ccacp gateway --port 19789`. `~/Library/LaunchAgents/com.squad.ccacp.plist` runs it (RunAtLoad + KeepAlive; label `com.squad.ccacp`; logs to `~/.openclaw-ccacp/gateway.log`). Load: `launchctl bootstrap gui/501 ~/Library/LaunchAgents/com.squad.ccacp.plist`.

- [ ] **Step 3: Usage doc.** `docs/usage-acp-tmux.md`: the app-config prerequisites (already applied on `A0BHRFSK66T`), the `ccacp-setup.sh` bootstrap, the PreToolUse hook install (Task 7 Step 2), the command table, and `tmux attach -t cc_<sessionKey>` to watch/take over.

- [ ] **Step 4: End-to-end smoke (manual).**
  1. `launchctl kickstart -k gui/501/com.squad.ccacp`; confirm the gateway connects (log: Slack connected, `acp-tmux backend live`).
  2. DM `@cc-gateway` "in one sentence, what is this repo?" → a `cc_*` tmux session spawns, claude answers, the reply streams into the DM thread with the real typing indicator.
  3. `tmux attach -t cc_<key>` → the live interactive claude TUI is visible (tmux features preserved).
  4. `!auto on` → ask for a command-running task → runs without an in-pane prompt. `!stop` interrupts. `!status` returns a snapshot. `!keys Escape` reaches the pane.
  5. Kill + restart the ccacp gateway mid-session → no replay; a new message resumes.
  6. Confirm the official gateway + `~/.openclaw` were never modified (mtime check).

- [ ] **Step 5: Commit.** `git add docs/usage-acp-tmux.md scripts/ccacp-setup.sh && git commit -m "feat(acp-tmux): ccacp config + launchd service + usage docs"`

---

## Notes for the executor

- **Task 1 is a hard gate.** Do not proceed to Task 2 until Step 5/6 pass. If the trusted-tier imports or reused-module bundling fail, escalate — the fallback (bundling the plugin with a bundler, or vendoring the small tmux/tail modules into the plugin) changes later tasks' import paths.
- **Reused modules** are imported by relative path (`../../src/gateway/*`, `../../../src/gateway/*` from `plugins/acp-tmux/src/`). If the OpenClaw loader does not bundle imports outside the plugin dir (discovered in Task 1), vendor `spawn.ts`/`tail.ts`/`render.ts`/`sessions.ts` into `plugins/acp-tmux/vendor/` and update imports; the unit tests import the same modules so they stay valid.
- **SDK signature drift:** every `openclaw/plugin-sdk/*` import and `manager.*` call is cited from installed `2026.6.10` source but the plugin loads against whatever `ccacp` resolves; confirm names against the live `.d.ts` in Tasks 1, 5, 7, 8 and adjust the thin adapters (never the pure functions).
- **Deferred to v1.1 (out of THIS plan's scope):** `!use <room>` and `!new <path>`. The spec flags
  both as "awkward" — they require runtime config mutation (register a new `agents.list` entry +
  Slack `bindings[]` + `mkdir` for `!new <path>`, and close+reinit+rebind for `!use <room>`), which
  is a distinct sub-project on top of the clean command set. Task 8 ships `!new` (fresh session, no
  path); the project-creation/switching variants get their own plan once the core loop is proven. If
  the executor wants them in v1, add a Task 8b that (a) writes an `agents.list`/`bindings` config
  patch via the gateway's config API and (b) calls `initializeSession({ agent, cwd })` — but do not
  block Tasks 1–9 on it.
- **`current_mode_update` event:** `setMode` writes the policy and returns void; the user-facing
  confirmation is the `cc-commands` reply ("✅ auto-approve ON"). Emitting an ACP `current_mode_update`
  status event is optional polish (it would ride the next `runTurn`) and is not required for v1.
- **Migration:** once Task 9's smoke passes, the current bolt gateway (`src/gateway/slack.ts`, the
  bolt/reaction/approval code in `index.ts`, `com.squad.slack-gateway` launchd) can be retired in a
  follow-up — out of scope for this plan.
