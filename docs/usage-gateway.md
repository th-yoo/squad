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
    "Notification": [{ "hooks": [{ "type": "command", "command": "sh $SQUAD_REPO/hooks/gateway-post.sh" }] }]
  }
}
```
The shim is a no-op when the gateway is down; only sessions whose cwd matches a mapped `workdir`
are bridged — every other CC session is ignored.

## Run

```bash
SLACK_BOT_TOKEN=xoxb-… SLACK_APP_TOKEN=xapp-… squad gateway serve
```
The squad bus auto-starts on first use as usual; the gateway is a separate process by design
(restarting it never drops the bus). The bus address is auto-discovered (`~/.squad/server.port`);
the config's `squadUrl` is only a fallback for when that discovery fails.

## Use

- Message a mapped channel → injected into that room's claude pane (spawned in tmux on demand:
  session name = room, running in the mapped workdir). `tmux attach -t <room>` for shared typing.
- Assistant prose is mirrored in full; tool calls appear as one updating `⚡` message per turn;
  `🔔` + a pane snapshot means the session is waiting on you — reply in the channel (`1`, `y`, or text).

## Smoke checklist (manual)

1. `squad gateway serve` → logs `hooks on 127.0.0.1:4321`.
2. `curl -s localhost:4321/health` → `{"ok":true}`.
3. Post "hello" in the mapped channel → tmux session appears (`tmux ls`), message lands in claude.
4. Claude's reply text shows up in the channel; tool use shows as an updating ⚡ message.
5. Trigger a permission prompt → 🔔 + snapshot arrives; reply `1` → session proceeds.
6. Kill and restart the gateway mid-session → no replayed messages, mirroring resumes.
