# OpenClaw-hosted CC gateway via a custom `acp-tmux` backend — design

Replace our hand-rolled Slack gateway (bolt transport + tmux driving + reaction/status/approval
code) with an **isolated OpenClaw instance** that reuses OpenClaw's Slack transport and gateway
runtime, while keeping our tmux model via a **custom ACP runtime backend** that drives a real
interactive `claude` in tmux. The official OpenClaw gateway and `~/.openclaw` are never touched.

**Goal:** Slack ↔ real interactive Claude Code (tmux, live-attachable) with OpenClaw's polished
transport (DM / assistant threads / typing / reactions), plus our `!`-commands — minimum custom code.

## Architecture

```
Slack ──▶ isolated OpenClaw gateway  (profile `ccacp`, own config/state/port, OUR Squad app tokens)
            ├ @openclaw/slack     — transport: DM, assistant threads, typing, reactions   (npm, reused)
            ├ cc-commands         — OUR plugin: !help/!resume/!new/!use/!auto/!stop/!keys/!status/!mode
            └ acp-tmux            — OUR plugin: an AcpRuntime backend that runs `claude` in tmux
                                     and streams turn output from the transcript JSONL
```

Nothing here mutates `~/.openclaw`, the running official gateway, or the OpenClaw Slack app
(`A0BDD5KUW9Z`). Isolation via `openclaw --profile ccacp …` (state under `~/.openclaw-ccacp`), a
distinct gateway port, and our separate Squad CC Gateway app (`A0BHRFSK66T`) — a separate Slack app is
required anyway (one Socket Mode session per app per host).

## Components

### 1. Isolated instance (`--profile ccacp`)
- `openclaw --profile ccacp setup`; config at `~/.openclaw-ccacp/openclaw.json`; `gateway --port 19789`.
- Slack account configured with our Squad app's `xoxb`/`xapp` tokens (from `~/.squad/slack-gateway.env`).
- Runs as a launchd service (mirrors the current gateway's service pattern).

### 2. `@openclaw/slack` (reused, config only)
- `openclaw --profile ccacp plugins install @openclaw/slack`; provides DM/assistant-threads/typing/
  reactions/threading out of the box — replacing everything in our `slack.ts`.

### 3. `acp-tmux` backend plugin (OUR code — the core work)
A third-party OpenClaw plugin that at service start calls
`registerAcpRuntimeBackend({ id: "acp-tmux", runtime })` (public export
`openclaw/plugin-sdk/acp-runtime-backend`; acpx registers identically as a third-party peer-dep plugin).

`runtime: AcpRuntime` implements the contract (`types.openclaw-CXiJ86ZN.d.ts:185-231`):
- **`ensureSession(input)` → `AcpRuntimeHandle`** — spawn/adopt a tmux `claude` pane in `input.cwd`
  (`--resume input.resumeSessionId` when given); resolve the CC transcript path; encode `{pane,
  transcriptPath}` into the serializable `handle.runtimeSessionName`. Reuses our `spawn.ts`.
- **`runTurn(input)` → `AsyncIterable<AcpRuntimeEvent>`** (required) — `tmux send-keys` the prompt,
  then tail the transcript from the stored offset and `yield` mapped events (below). Emit a terminal
  `{type:"done"}` on Stop — **mandatory**, else core fails the turn `ACP_TURN_FAILED`. Reuses our
  `tail.ts` + `render.ts` + the Stop/offset logic from `index.ts::pumpOnce`.
- **`cancel(input)`** (required) — `tmux send-keys Escape`.
- **`close(input)`** (required) — optional `tmux kill-session` when `discardPersistentState`.
- **`setMode(input)` / `setConfigOption(input)`** — implemented (not left optional) so `!auto` flows
  through ACP rather than a side hack (see **`!auto` via the ACP packet** below).
- **`getCapabilities`** — advertise the permission control so the gateway knows `!auto` is supported:
  `{ modes: ["normal","auto"], controls: ["set_mode"] }` (exact `AcpRuntimeCapabilities` field names
  confirmed in Task 1). Emit a `current_mode_update` `status` event whenever the mode changes.
- Optional: `getStatus` (pane liveness / offset), `doctor` (`claude --version` + tmux probe).

**Transcript JSONL → `AcpRuntimeEvent` mapping** (the 5-event union is narrower than raw ACP):
| Transcript line | Event |
|---|---|
| assistant `text` block | `{type:"text_delta", text, stream:"output", tag:"agent_message_chunk"}` |
| assistant `thinking` block | `{type:"text_delta", text, stream:"thought", tag:"agent_thought_chunk"}` |
| assistant `tool_use` block | `{type:"tool_call", text, toolCallId, title, status:"in_progress", tag:"tool_call"}` |
| user `tool_result` block | `{type:"tool_call", text, toolCallId, status:"completed"|"error", tag:"tool_call_update"}` |
| turn end (Stop hook / idle pane) | `{type:"done", stopReason}` — **required terminal** |
| failure | `{type:"error", message, code}` |

There is no dedicated `tool_result` event — a completed tool is a second `tool_call` keyed by the same
`toolCallId`. Turn-completion has no transcript marker, so a **Stop hook** (installed for `ccacp`
sessions, gated like our current `SLACK_GATEWAY_SESSION` marker) signals `done`; offset tracking (as in
`pumpOnce`) prevents replaying prior turns.

**`!auto` via the ACP packet (request/response).** The permission *mode* is carried through ACP's own
control channel, not an in-pane side hack:

```
Slack "!auto on"
  → cc-commands inbound_claim
  → manager.setSessionRuntimeMode({ sessionKey, runtimeMode:"auto" })   // gateway → backend REQUEST
  → acp-tmux backend.setMode({ handle, mode:"auto" })                    // our packet handler
        · flips this session's PreToolUse policy to approve-all (writes the per-session
          gateway-approve state the hook reads; scoped by the SLACK_GATEWAY_SESSION-style marker)
        · (optionally Shift+Tab the pane to reflect CC's own auto-accept where it maps)
  → RESPONSE: resolve setMode, and emit { type:"status", tag:"current_mode_update", text:"auto" }
```

So the request is the ACP `session/set_mode` (or `session/set_config_option` for a finer
`permissionProfile`) handled by our backend's `setMode`/`setConfigOption`; the response is the resolved
call plus a `current_mode_update` event that confirms the new mode back to the user. Modes:
`"normal"` (PreToolUse asks/denies per policy) ↔ `"auto"` (approve-all), matching acpx's
`permissionMode` semantics (`approve-all | approve-reads | deny-all`).

**Enforcement** still happens in-pane (the PreToolUse hook is what actually allows/denies the tool),
but the **control** is a first-class ACP request/response — so `!auto` is protocol-native, survives
restarts via session state, and could later be driven by any ACP client, not just our commands.

**Not in v1:** *per-tool interactive* approval (a Slack prompt per tool call) — the ACP event union has
no per-request permission member, so individual approvals aren't surfaced; only the mode toggle is.

### 4. `cc-commands` plugin (OUR code — small)
A hook-only plugin (`definePluginEntry` + `api.on("inbound_claim", …)`). `!`-prefixed (not `/`) tokens
correctly reach the hook on a bound conversation, and `{handled:true}` claims the message (suppresses
normal dispatch — `dispatch-B2e1grFo.js:1179-1201`). Drives sessions via the side-channel import
`openclaw/plugin-sdk/acp-runtime` → `getAcpSessionManager()`, keyed by `event.sessionKey`:

| Command | Implementation |
|---|---|
| `!help` | static reply |
| `!stop` | `manager.cancelSession({sessionKey})` — clean |
| `!auto` | `manager.setSessionRuntimeMode(...)` / permission profile — clean |
| `!resume` | `manager.initializeSession({resumeSessionId})` — clean |
| `!new` | `closeSession({discardPersistentState})` + `initializeSession()` — compose |
| `!new <path>` | createProject (mkdir + register agent/binding) + fresh session — compose |
| `!use <room>` | close + `initializeSession({agent,cwd})` + rebind — awkward, no atomic switch |
| `!status`/`!keys`/`!mode` | direct tmux on the pane in the handle (preserved — we keep a real pane) |

### 5. Binding + selection (config)
- Default backend: `acp.backend: "acp-tmux"` (`AcpConfig`).
- Per-project agent: `agents.list[] = { id:<room>, runtime:{type:"acp", acp:{backend:"acp-tmux",
  agent:"claude", cwd:<workdir>, mode:"persistent"}} }`.
- Slack binding: `bindings[] = { type:"acp", agentId:<room>, match:{channel:"slack", peer:{kind,id}},
  acp:{backend:"acp-tmux"} }`.

## Risks / gates
- **Trusted-tier import (Task 1 GATE):** `getAcpSessionManager` / `registerAcpRuntimeBackend` are
  imported directly (not via the injected `api`). Task 1 stands up the profile + a stub backend +
  stub command plugin and **proves both imports load and function in a real `ccacp` gateway build**
  before any further work. If they don't load for a third-party plugin, the whole approach changes.
- **Turn-completion / Stop detection** — the flagged hardest part, but re-homed from our working
  gateway (Stop hook + offset), so low residual risk.
- **Version skew:** installed core `2026.6.10` vs `@openclaw/acpx`/`@openclaw/slack` `2026.7.1`.
  Task 1 also confirms plugin `compat`/peer-dep acceptance under our installed binary; bump the
  `ccacp` binary if required (independent of the global install used by the official gateway).

## Migration & code reuse
- Reuse from the current squad gateway: `spawn.ts` (tmux primitives), `tail.ts` + `render.ts`
  (transcript → messages), and the Stop/offset logic from `index.ts::pumpOnce`.
- Retire once `acp-tmux` works: `slack.ts` (→ `@openclaw/slack`), the bolt/socket-mode layer, the
  reaction/working-indicator/approval code in `index.ts` (→ OpenClaw + in-pane policy).
- Plugins live in the squad repo (`plugins/acp-tmux/`, `plugins/cc-commands/`) to import the reused
  modules directly.

## Testing
- Unit: transcript-line → `AcpRuntimeEvent` mapper (table-driven, reuse render tests); handle
  encode/decode; command → manager-call routing (fake `AcpSessionManager`).
- Integration (Task 1 gate): the two trusted-tier imports load; a stub backend registers and a stub
  `inbound_claim` claims a message in a live `ccacp` gateway.
- End-to-end (manual): DM the Squad app → routed to a `claude` tmux pane → streamed reply with real
  typing indicator; `tmux attach` shows the live pane; `!stop`/`!resume`/`!new` behave.

## Out of scope (v1)
- Interactive gateway-side tool approval (ACP has no permission event; in-pane policy only).
- Non-Slack channels (Discord etc. come free from OpenClaw later if wanted).
