#!/bin/sh
# One-step install: wire the `squad` binary to THIS plugin's bundled CLI, so installing the
# plugin is all you need (the plugin ships cli/ + src/ + node_modules).
#
# Create-if-missing ONLY — never clobber an existing shim (e.g. a developer's shim that points at a
# working repo). Silent (no stdout → no SessionStart context pollution). Always exits 0.
#
# Prereqs the plugin can't provide: `bun` on PATH, and ~/.local/bin on PATH.
ROOT="$CLAUDE_PLUGIN_ROOT"
[ -n "$ROOT" ] || exit 0
BIN="$HOME/.local/bin/squad"
if [ ! -e "$BIN" ]; then
  mkdir -p "$HOME/.local/bin" 2>/dev/null
  printf '#!/bin/sh\nexec bun "%s/cli/squad.ts" "$@"\n' "$ROOT" > "$BIN" 2>/dev/null && chmod +x "$BIN" 2>/dev/null
fi
exit 0
