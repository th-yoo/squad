#!/bin/sh
# PreToolUse approval relay — ONLY for gateway-spawned sessions (marked with SLACK_GATEWAY_SESSION,
# set via `tmux new-session -e` in spawn.ts). For any other session — a user's own interactive claude,
# adopted or started by hand in a mapped dir — output nothing so Claude Code uses its normal, in-pane
# permission flow.
if [ -z "$SLACK_GATEWAY_SESSION" ]; then cat >/dev/null 2>&1; exit 0; fi
# POST the hook JSON; the gateway holds the response until the user answers y/n in Slack, then returns
# the permission-decision JSON, which we hand straight back to Claude Code on stdout. --max-time must
# exceed the gateway's approval timeout; on any failure, output nothing (falls back to normal flow).
curl -s --max-time 300 -X POST -H 'content-type: application/json' --data-binary @- \
  "http://127.0.0.1:${SLACK_GATEWAY_PORT:-4321}/hook" 2>/dev/null || true
