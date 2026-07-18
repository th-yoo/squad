# Slack Assistant DM Surface — design

A second entry point to the slack-gateway: Slack's **Agents & AI Apps** assistant (a 1:1 DM with
`@cc-gateway`) that drives the same project panes as the channel surface, but with a *real* animated
"thinking…" typing indicator (`assistant.threads.setStatus`) instead of the reaction stand-in.

The existing channel surface (`#cc-*`, reaction indicator) is unchanged and stays fully working. The
two surfaces coexist; a room's replies go to whichever surface last spoke to it.

## Prerequisite (manual, one-time — user action)

On app `A0BHRFSK66T`:
- Enable **Agents & AI Apps** (the "Agents" page) and the **App Home → Messages/chat** tab.
- Add bot scopes: `assistant:write`, `im:history` (+ existing `chat:write`, `channels:*`, `reactions:write`).
- Event subscriptions: `assistant_thread_started`, `assistant_thread_context_changed`, `message.im`.
- OAuth-reinstall (xoxb token stays the same). Socket Mode already on — assistant events ride it.

Until this is done the DM surface is dormant; the channel surface is unaffected.

## Routing — Hybrid (decided)

A DM message resolves to a project *room* by, in order:
1. **Thread context** — the channel the user is viewing when they use the assistant
   (`assistant_thread_context_changed` / `getThreadContext` → `channel_id`). If that channel maps to a
   project (`routeForChannel`), use its room.
2. **Selected current room** — `!use <room>` sets a per-thread current room (persisted in state,
   keyed by the assistant thread). Used when context is absent or unmapped.
3. **Default** — the config's first project when nothing else is set.

On `assistant_thread_started`: post suggested prompts, one per configured project
("Work on `<room>`"), plus a short hint about `!use`. Selecting one (or `!use <room>`) sets the
current room. `setTitle` reflects the active room.

## Mirror destination — last-surface-wins

A `Dest` is where a room's turn output + indicator go:
- `{ kind: "channel", channel }` — post to `#cc-<room>`, reaction indicator (today's behavior).
- `{ kind: "dm", imChannel, threadTs }` — post into the assistant thread, `setStatus` indicator.

`roomDest: Map<room, Dest>` is updated on every inbound: a channel message sets the channel dest, a DM
message sets the DM dest. The pump, working-indicator, and tool-approval prompt all read the room's
current dest. Default (no DM ever) = channel — so nothing changes for channel-only use. One dest at a
time per room ⇒ never a double-post.

## Working indicator per surface

- **channel dest:** existing reaction lifecycle (👀→⏳→✅, ❌) on the triggering message — unchanged.
- **dm dest:** `assistant.threads.setStatus({channel_id: imChannel, thread_ts, status: "claude is
  working…", loading_messages:[…]})` while the pane is busy; cleared (`status: ""`) when it goes idle
  or a reply is posted. Driven by the same poll (`updateWorking`) off the pane busy-state.

## Tool approvals (🔐) across surfaces

`pendingApprovals` and the interrupt/queue prompts move from channel-keyed to **room-keyed**. The
PreToolUse relay (`onHook`) posts the 🔐 to the room's current dest and registers the pending decision
by room; a bare `y`/`n` from *either* surface (channel handler or DM handler) resolves it. `autoApprove`
stays keyed by the config channel (a per-project toggle, unchanged).

## SlackPort additions

- Receive: `onAssistantThreadStarted(cb)`, `onAssistantMessage(cb: (m: AssistantInbound) => void)` where
  `AssistantInbound = { imChannel, threadTs, user, text, contextChannelId? }`. Implemented via Bolt's
  `Assistant` class (`app.assistant(new Assistant({ threadStarted, threadContextChanged, userMessage }))`).
- Send: `postThread(imChannel, threadTs, text) → ts`, `updateThread(imChannel, ts, text)`,
  `setAssistantStatus(imChannel, threadTs, status)` (empty string clears),
  `setSuggestedPrompts(imChannel, threadTs, prompts[])`, `setAssistantTitle(imChannel, threadTs, title)`.
  All thin `app.client.*` wrappers (chat.postMessage/update with `thread_ts`, assistant.threads.*).

The channel `message` event path, `post/update/react/unreact/ensureChannel` are untouched.

## Gateway wiring

- New `handleAssistantInbound(m)`: resolve room (hybrid) → set `roomDest[room] = {dm,…}` → reuse
  `enqueueDelivery`/`deliverInbound` to spawn+inject into the room's pane. `!use`/`!`-commands parsed
  first (same `handleControl`, now dest-aware for its acks).
- `pumpOnce`: post/update to the binding's room dest (channel → `post`; dm → `postThread`).
- `updateWorking`: branch on dest — reaction swap (channel) or setStatus (dm).
- `deliverInbound` queue/failure notices go to the active dest.

## Persistence & lifecycle

- `state.dmThreads: { [threadKey]: { imChannel, threadTs, room } }` and `roomDest` — thread's current
  room survives restart; `roomDest` re-derived on next inbound (in-memory ok, defaults to channel).
- Assistant thread context saved via `saveThreadContext` (Bolt persists it in the thread metadata; we
  also cache `contextChannelId` per thread for routing).

## Testing (bun:test)

- Routing resolution: context-maps-to-room > `!use` selection > default; unmapped context falls through.
- `Dest` selection: channel inbound → channel dest; DM inbound → dm dest; default channel.
- Pump mirrors to the right sink (fake SlackPort records postThread vs post).
- setStatus lifecycle: busy → status set; idle → status cleared; idempotent across polls.
- Approvals room-keyed: 🔐 posted to active dest; `y` from DM resolves; `n` from channel resolves.
- Suggested prompts on thread start list configured projects.
- Fake SlackPort gains the assistant methods; existing channel tests unaffected.

## Out of scope (v1)

- Rich blocks / file uploads in the DM (plain text mirroring, as channels).
- Multiple concurrent assistant threads targeting different rooms simultaneously beyond the
  per-thread current-room selection (last-surface-wins already covers the common case).
