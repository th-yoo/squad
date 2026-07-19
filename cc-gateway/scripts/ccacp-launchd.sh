#!/usr/bin/env bash
# launchd entry for the isolated ccacp OpenClaw gateway. Sources the Squad Slack tokens.
set -euo pipefail
export PATH="$HOME/.nvm/versions/node/v24.14.1/bin:$PATH"
export OPENCLAW_STATE_DIR="$HOME/.openclaw-ccacp"
set -a; . "$HOME/.squad/ccacp-slack.env"; set +a   # SLACK_BOT_TOKEN / SLACK_APP_TOKEN (CC ACP Gateway app A0BJ9S9EHGA)
exec openclaw --profile ccacp gateway --port 19789
