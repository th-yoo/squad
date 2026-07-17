# Slack gateway — design

**Date:** 2026-07-18
**Status:** approved design, pre-plan

## Overview

A daemon that bridges Slack and live Claude Code sessions running in tmux, full
duplex: Slack messages are injected into a session as user prompts; the
session's activity (assistant text + tool summaries + blocking prompts) is
mirrored back to Slack. If a mapped channel has no live session, the gateway
spawns one.

The gateway is a **squad peer**, not new injection machinery. Inbound delivery
reuses squad's calibrated pty injection (busy-gate, defer/retry, watermarks);
the gateway never runs `tmux send-keys` for message delivery itself. Outbound
mirroring is transcript-based via Claude Code hooks, because squad has no
output-capture surface.

## Requirements (from brainstorm)

- Full duplex; spawn session if missing.
- Sessions always run inside tmux (accepted convention).
- **Channel per session-room**: one Slack channel maps to one squad room.
- Mirror verbosity: assistant text in full, tool calls as one-liners,
  permission/question prompts relayed and answerable from Slack.
- Channel→workdir binding via a config map.
- Mac has no public IP: solved by Slack **Socket Mode** — the gateway is an
  outbound WebSocket client; Slack's servers are the public endpoint. No VPS,
  no inbound port. (A self-hosted relay is explicitly a non-goal.)

## Verified platform constraints (2026-07)

- No supported IPC to inject into a running interactive CC session → terminal
  (tmux pty) is the only injection path. Squad already owns this correctly.
- Resuming one session id from two processes interleaves/corrupts transcripts
  → the gateway never resumes; the tmux pane is the single session owner.
- Hooks receive `session_id`, `cwd`, `transcript_path` → transcript JSONL is
  the clean mirror source.
- Permission dialogs never appear in the transcript → they are relayed via
  `Notification` hook + `tmux capture-pane` snapshot.
- Claude Tag (Claude in Slack) is cloud-only, cannot see local sessions —
  unrelated product, not used.

## Architecture

```mermaid
flowchart LR
    subgraph Slack cloud
        S[Slack Socket Mode WSS]
    end
    subgraph Mac
        G[slack-gateway daemon<br/>squad repo, Bun/TS]
        Q[squad daemon :4319]
        P[tmux pane: claude]
        T[transcript JSONL]
        H[CC hooks]
    end
    S <-->|outbound WSS| G
    G -->|POST /rpc msg send as member 'yoo'| Q
    Q -->|pty inject, busy-gate| P
    P --> T
    H -->|POST session_id + transcript_path + cwd| G
    G -->|tail + render| S
```

Components:

- **`src/gateway/`** in the squad repo — a separate daemon, a *client* of the
  squad server via its public HTTP API. It does not import squad server
  internals (db, deliver); it may share `types.ts`-level types. Same repo,
  **two processes**: the bus must survive gateway restarts (token rotation,
  Slack outages) and stay dependency-light (`@slack/bolt` lives only in the
  gateway's import graph). Operationally it presents as one tool: launched via
  a **`squad gateway serve`** CLI subcommand (mirroring `squad serve`), so one
  binary supervises both long-running processes under launchd.
  - `slack.ts` — Bolt Socket Mode client (inbound events, outbound chat.write).
  - `config.ts` — config parsing + channel↔room/workdir routing + user allowlist.
  - `types.ts` — shared gateway types.
  - `hookServer.ts` — localhost HTTP listener for CC hook POSTs.
  - `tail.ts` — transcript JSONL tailer (offset-tracked, per session).
  - `render.ts` — transcript events → Slack messages (pure; unit-tested).
  - `squadClient.ts` — thin client of squad's public HTTP API.
  - `spawn.ts` — spawn-if-missing/adopt: tmux session + squad registration.
  - `state.ts` — small persisted state (bindings, transcript offsets).

## Config

`~/.squad/slack-gateway.json` (tokens via env, not in the file):

```jsonc
{
  "port": 4321,                     // hook listener (localhost only)
  "allowUsers": ["U0XXXXXXX"],      // Slack user ids allowed to drive sessions
  "channels": {
    "cc-meta-harness": { "room": "meta-harness", "workdir": "~/z2/meta-harness" },
    "cc-squad":        { "room": "squad",        "workdir": "~/z2/squad" }
  }
}
```

Env: `SLACK_BOT_TOKEN` (xoxb, scopes: `chat:write`, `channels:history`,
`channels:read`), `SLACK_APP_TOKEN` (xapp, `connections:write` for Socket
Mode). Slack app is single-workspace, manually installed.

## Inbound flow (Slack → session)

1. Message event in a mapped channel from an allowlisted user (bot's own
   messages and unmapped channels ignored).
2. If the room has no online pane member → spawn (below).
3. Gateway POSTs `msg send` to squad `/rpc` as seated member `yoo`
   (no pane; seated via `member add` on first use). Delivery to the claude
   pane is squad's job — busy-gate, deferral, backlog cap all apply. The agent
   sees `[squad #meta-harness] yoo: …`, indistinguishable from any peer
   message.
4. Replies to permission prompts are ordinary inbound messages; the injection
   lands in the dialog (squad's gate treats a dialog-showing pane as
   not-busy). If a dialog rejects text input, the raw keys fallback below
   applies.

Because inbound rides squad rooms, a channel can address a multi-agent room
with zero extra code.

## Outbound flow (session → Slack)

1. Hooks in `~/.claude/settings.json` — `SessionStart`, `Stop`, and
   `Notification` — POST their JSON to `http://127.0.0.1:4321/hook`
   (fire-and-forget, ~1s timeout, silent no-op when the gateway is down, so
   normal CC use is unaffected).
2. Gateway filters by `cwd`: only sessions whose cwd matches a mapped workdir
   are bridged; every other CC session on the machine is ignored.
3. `SessionStart` registers `session_id → transcript_path`; the tailer polls
   the JSONL (~1s while live) from the last persisted offset.
4. Rendering per turn:
   - assistant text blocks → posted in full (chunked at Slack's limit);
   - tool calls → one-liners (`⚡ Bash: bun test → ok`) batched into a single
     per-turn message updated via `chat.update` (rate-limit friendly);
   - thinking blocks omitted.
5. `Notification` (permission request / waiting for input) → post the hook's
   message plus a `tmux capture-pane` snapshot in a code block so the dialog
   is visible from Slack.
6. `Stop` → flush the turn.

## Spawn-if-missing

`tmux new-session -d -s <room> -c <workdir> claude`, resolve the new pane id,
then register it as room member `<room>-agent` via the same squad RPC that
`squad join` uses. `tmux attach -t <room>` from a terminal gives shared typing
with Slack at any time — both inputs serialize through the one pty.

## Error handling

- **Gateway restart:** bindings and transcript offsets persisted in
  `~/.squad/slack-gateway-state.json`; on start, re-list tmux sessions and
  squad members, resume tails from offsets. Missed turns are caught up from
  the transcript (it's the source of truth).
- **Slack outage / WSS drop:** Bolt reconnects; sessions are unaffected (the
  gateway observes and injects, never owns session state).
- **Squad daemon down:** inbound messages get a Slack ⚠️ reply; outbound
  mirroring continues (it doesn't depend on squad).
- **Dead pane:** squad marks the member offline; next inbound message
  triggers spawn into a fresh tmux session (new CC session, old transcript
  left as-is).

## Testing

- Unit (bun test, no network): `render.ts` transcript-event → Slack-block
  fixtures; `routes.ts` mapping/allowlist; `tail.ts` offset resume on
  truncated/partial JSONL lines.
- Integration: fake Slack client (record calls) + real squad daemon on a temp
  `SQUAD_HOME` + a scripted fake "claude" pane, exercising inbound inject and
  spawn paths — mirroring squad's existing test conventions.
- Manual smoke: real workspace app, one mapped channel, end-to-end turn.

## Non-goals

- Self-hosted public relay server (Socket Mode suffices).
- Multi-workspace Slack apps, Slack threads-per-session, DMs.
- Mirroring outbound via squad rooms (would spam peers with tool noise).
- Driving non-claude member kinds (goose is pull-only in squad today).
- Claude Tag integration.

## Open risks

- **Dialog keystrokes:** permission dialogs take arrow/enter or number keys;
  squad's injector submits text lines. Expected fine (dialogs accept number
  keys), but if a dialog rejects that, add a narrow `raw-keys` escape hatch:
  a Slack message like `!keys 1` that the gateway passes as literal
  keystrokes — the one deliberate bypass of squad delivery, dialog-state only.
- **Notification hook coverage:** exact `Notification` payloads for
  permission-vs-idle need verifying against the installed CC version during
  implementation.
