<!-- docs/usage-gateway.md -->
# slack-gateway — usage

Full-duplex Slack ↔ Claude Code bridge. Design: `docs/superpowers/specs/2026-07-18-slack-gateway-design.md`.

## One-time setup

**1. Slack app** (api.slack.com/apps → create, from scratch):
- Enable **Socket Mode** (this is why no public IP is needed) → create an app-level token with
  scope `connections:write` → `SLACK_APP_TOKEN` (xapp-…).
- OAuth bot scopes: `chat:write`, `channels:history`, `channels:read` (add `groups:history`,
  `groups:read` for private channels) → install to workspace → `SLACK_BOT_TOKEN` (xoxb-…).
- Event Subscriptions → subscribe to bot event `message.channels` (and `message.groups` if private).
- Create the channels (e.g. `#cc-meta-harness`) and **/invite the bot** to each.

**2. Gateway config** — `~/.squad/slack-gateway.json`:
```json
{
  "allowUsers": ["U0XXXXXXX"],
  "channels": {
    "cc-meta-harness": { "room": "meta-harness", "workdir": "~/z2/meta-harness" }
  }
}
```
(`allowUsers`: your Slack member id — profile → three-dot menu → Copy member ID. Empty list = deny all.)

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
