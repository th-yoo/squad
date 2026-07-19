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
