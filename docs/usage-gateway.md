# slack-gateway — usage

Full-duplex Slack ↔ Claude Code bridge. Design: `docs/superpowers/specs/2026-07-18-slack-gateway-design.md`.

## One-time setup

**1. Slack app** (api.slack.com/apps → create, from a manifest is fastest):
- Enable **Socket Mode** (this is why no public IP is needed) → create an app-level token with
  scope `connections:write` → `SLACK_APP_TOKEN` (xapp-…).
- OAuth bot scopes: `chat:write`, `channels:history`, `channels:read`, `groups:history`,
  `groups:read`, plus **`channels:manage`** (so the gateway can auto-create `#cc-*` channels).
  Install to workspace → `SLACK_BOT_TOKEN` (xoxb-…).
- Event Subscriptions → subscribe to bot event `message.channels` (and `message.groups` if private).
- **Assistant DM surface (optional):** to also drive claude from the bot's DM with a real animated
  "thinking…" indicator, enable **Agents & AI Apps** (the "Agents" page) + **App Home → Messages tab**,
  add scopes `assistant:write` and `im:history`, subscribe to `assistant_thread_started`,
  `assistant_thread_context_changed`, `message.im`, and reinstall. The channel surface works without
  this; the DM surface stays dormant until it's enabled.
- Channels are **auto-created and joined** from your config (below) on `squad gateway serve` — you
  don't create or invite them by hand. (A channel that already exists but the bot isn't in needs the
  `channels:join` scope, or a manual `/invite`.)

**2. Gateway config** — `~/.squad/slack-gateway.json`. List your project workdirs; the room and
channel are derived by convention (`~/z2/meta-harness` → room `meta-harness` → channel
`#cc-meta-harness`):
```json
{
  "allowUsers": ["*"],
  "projects": ["~/z2/meta-harness", "~/z2/squad"]
}
```
- `allowUsers`: `["*"]` allows any human in the workspace (bot/edited messages are always ignored, so
  there's no echo loop); a list of member ids (`["U0XXXXXXX"]`, profile → ⋯ → Copy member ID)
  restricts to those; `[]` denies all. Use `["*"]` only when you're the sole human in the workspace.
- Need an explicit name or a workdir whose basename collides with another? Add a `"channels"` map
  (`{ "cc-foo": { "room": "foo", "workdir": "…" } }`) — explicit entries win over derived ones.

Tokens go in the environment, not this file — see **Run**.

**3. Claude Code hooks** — merge into `~/.claude/settings.json` (`$SQUAD_REPO` = this repo's path):
```json
{
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "sh $SQUAD_REPO/hooks/gateway-post.sh" }] }],
    "Stop":         [{ "hooks": [{ "type": "command", "command": "sh $SQUAD_REPO/hooks/gateway-post.sh" }] }],
    "Notification": [{ "hooks": [{ "type": "command", "command": "sh $SQUAD_REPO/hooks/gateway-post.sh" }] }],
    "PreToolUse":   [{ "matcher": "Bash|Edit|MultiEdit|Write|NotebookEdit",
                       "hooks": [{ "type": "command", "command": "sh $SQUAD_REPO/hooks/gateway-approve.sh", "timeout": 310 }] }]
  }
}
```
- `gateway-post.sh` (SessionStart/Stop/Notification) is fire-and-forget mirroring — a no-op when the
  gateway is down; only sessions whose cwd matches a mapped `workdir` are bridged.
- `gateway-approve.sh` (PreToolUse) relays tool-permission prompts to Slack for approval. It
  **self-skips unless `SLACK_GATEWAY_SESSION` is set**, so it fires ONLY for gateway-spawned sessions —
  your own interactive claude (adopted, or started by hand) keeps approving tools in its own pane. Its
  `timeout` must exceed the gateway's approval timeout (240s); leave headroom (310s).

## Run

```bash
set -a; source ~/.squad/slack-gateway.env; set +a; squad gateway serve
```
The gateway is self-contained (no squad bus): it spawns/adopts tmux sessions, injects messages
directly, and mirrors via the transcript.

## Use

- Message a mapped channel → injected directly into that room's claude pane (spawned in tmux on
  demand: session = room name, in the mapped workdir). claude answers in plain text, mirrored to
  Slack. `tmux attach -t <room>` to watch or take over.
- Assistant prose is mirrored in full; tool calls appear as one updating `⚡` message per turn.
- Your message gets a reaction that tracks the turn — 👀 received → ⏳ working → ✅ done (❌ on
  failure). Slack has no native bot "typing…" indicator in channels, so this evolving reaction stands
  in for it while keeping the channel free of status messages. (A turn too fast to catch mid-flight
  stays at 👀.)
- When claude wants to run a mutating tool, a `🔐` prompt appears — reply `y` to allow or `n` to deny
  (auto-denies after 240s). Bare `y`/`n` in a channel with a pending approval answers it; anything
  else is treated as a new prompt. Send `!auto on` to skip these and let tools run freely (and
  `!auto off` to go back). Note: claude's own Shift+Tab "auto-accept" only covers *edits*, not Bash —
  the gateway's `!auto` is what controls whether Bash/tools need Slack approval.

### Assistant DM surface (optional second entry point)

If you enabled Agents & AI Apps (setup step 1), you can also talk to `@cc-gateway` in its **DM /
assistant pane** and get a *real* animated "claude is working…" status (`assistant.threads.setStatus`)
instead of the reaction stand-in. It drives the same project panes as the channels.

- **Routing is hybrid:** a DM message targets the project whose channel you're currently viewing (Slack
  passes that as thread-context); if you're not viewing a `#cc-*` channel, it uses the thread's `!use`
  selection, else the first configured project. Opening a new assistant thread offers a suggested
  prompt per project; `!use <room>` points the thread at one explicitly (persisted).
- **One surface at a time per room (last-surface-wins):** message a room from the DM and its replies +
  indicator + 🔐 prompts go to the DM thread; message it from the channel and they go back to the
  channel. Never double-posted. All the `!` commands work from either surface.

### Control commands (`!`-prefixed → raw keystrokes, sent immediately even while claude is busy)

| Command | Effect |
|---|---|
| `!help` | list the commands |
| `!new` | start a fresh session for this room; `!new <path>` creates a project at `<path>` (mkdir + `#cc-<basename>` + persisted to config) and opens CC there — from the DM it also points this thread at it |
| `!auto` | toggle tool auto-approve — `!auto on` runs tools without asking; `!auto off` requires 🔐 approval |
| `!history` | list recent prompts in the current session; `!history <n>` re-sends one |
| `!resume` | list this project's past sessions; `!resume <n>` continues one |
| `!status` | post a snapshot of the current claude pane |
| `!stop` (or `!esc`) | interrupt the current task (sends `Esc`) |
| `!mode` | cycle permission mode (`Shift+Tab`), reports the resulting mode |
| `!keys <k> …` | send raw tmux keys — e.g. `!keys 1`, `!keys Down Down Enter`, `!keys C-c` |
| `!use <room>` | (DM only) point this assistant thread at a project |

Anything without a leading `!` is sent to claude as a prompt — including `/slash` commands and skills
(`/compact`, `/context`, "use the systematic-debugging skill", etc.).

**Auto-continue:** the gateway remembers each room's most recent session, so if the tmux pane, the
gateway, or the mac restarts, the next message resumes that conversation (`claude --resume`) instead
of starting fresh — as long as the session is still on disk and no pane is currently open (resuming a
live session would corrupt its transcript, so `!resume <n>` kills any open pane first).

## Smoke checklist (manual)

1. `squad gateway serve` → logs `hooks on 127.0.0.1:4321`.
2. `curl -s localhost:4321/health` → `{"ok":true}`.
3. Post "in one sentence, what is this repo?" → tmux session appears (`tmux ls`), claude answers in
   plain text, mirrored back to the channel.
4. Ask for something that runs a command → `🔐 claude wants to run Bash: …` arrives; reply `y` → it
   runs and the result mirrors back.
5. Kill and restart the gateway mid-session → no replayed messages, mirroring resumes.
