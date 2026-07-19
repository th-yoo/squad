#!/usr/bin/env bash
# Idempotent bootstrap for the isolated ccacp OpenClaw instance. NEVER touches ~/.openclaw.
# Verified steps against installed OpenClaw 2026.6.10. Some steps (Slack tokens, channel ids) are
# interactive/manual and are called out below.
set -euo pipefail
export PATH="$HOME/.nvm/versions/node/v24.14.1/bin:$PATH"
export OPENCLAW_STATE_DIR="$HOME/.openclaw-ccacp"
PROFILE=ccacp
PORT=19789
REPO="$HOME/z2/squad/cc-gateway"

# 1. Profile config. `setup`/`onboard` is interactive (provider/model). Our agent is ACP-backed
#    (drives real claude, which has its own auth), so OpenClaw's own model provider is not used by it;
#    a minimal local config suffices. Ensure gateway.mode=local (else the gateway refuses to start).
openclaw --profile "$PROFILE" onboard --mode local || \
  echo "onboard skipped/failed — set gateway.mode=local manually, or run 'openclaw --profile $PROFILE setup'"

# 2. Transport + backend plugins. @openclaw/slack = DM/typing/reactions. (acpx is NOT needed — our
#    cc-gateway plugin IS the ACP backend.) Then link our plugin (single --link; loads as raw TS).
openclaw --profile "$PROFILE" plugins install @openclaw/slack || true
openclaw --profile "$PROFILE" plugins install --link "$REPO"

# 3. MANUAL: configure the ccacp Slack account with the Squad app tokens (never commit these):
#    set -a; source ~/.squad/slack-gateway.env; set +a
#    openclaw --profile ccacp channels   # add slack account with SLACK_BOT_TOKEN / SLACK_APP_TOKEN
#    Resolve the target channel id:  openclaw --profile ccacp channels status

# 4. Config patch: default backend + a per-project ACP agent + a Slack binding + gateway port.
#    Replace <#cc-squad id> with the id from step 3. (bindings can also be added live via /acp spawn.)
cat >/tmp/ccacp.patch.json5 <<'JSON5'
{
  gateway: { port: 19789 },
  acp: { enabled: true, backend: "acp-tmux" },
  agents: { list: [
    { id: "squad",        runtime: { type: "acp", acp: { backend: "acp-tmux", agent: "claude", cwd: "~/z2/squad",        mode: "persistent" } } },
    { id: "meta-harness", runtime: { type: "acp", acp: { backend: "acp-tmux", agent: "claude", cwd: "~/z2/meta-harness", mode: "persistent" } } }
  ]},
  bindings: [
    // { type: "acp", agentId: "squad", match: { channel: "slack", peer: { kind: "channel", id: "<#cc-squad id>" } }, acp: { backend: "acp-tmux" } }
  ]
}
JSON5
openclaw --profile "$PROFILE" config patch --file /tmp/ccacp.patch.json5 || \
  echo "config patch failed — apply /tmp/ccacp.patch.json5 manually"

# 5. Install the PreToolUse mode hook for ccacp-spawned claude panes (self-skips unless
#    ACP_TMUX_SESSION_KEY is set, so it never affects other claude sessions). Merge into
#    ~/.claude/settings.json PreToolUse: sh $REPO/hooks/acp-approve.sh
echo "NEXT: add a PreToolUse hook -> $REPO/hooks/acp-approve.sh (see README), then start the gateway."
echo "Coexistence: stop the old gateway first -> launchctl bootout gui/501/com.squad.slack-gateway"
