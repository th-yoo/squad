#!/bin/sh
# One-step install: wire the `squad` binary to THIS plugin so installing the plugin is all you need.
# Prefers a prebuilt zero-dependency standalone binary (bin/squad-<platform>, ships with the plugin);
# falls back to a `bun cli/squad.ts` shim if no binary for this platform is present.
#
# Create-if-missing ONLY — never clobber an existing shim (e.g. a developer's repo shim).
# Silent (no stdout → no SessionStart context pollution). Always exits 0.
ROOT="$CLAUDE_PLUGIN_ROOT"
[ -n "$ROOT" ] || exit 0
BIN="$HOME/.local/bin/squad"
[ -e "$BIN" ] && exit 0

# prebuilt standalone binary for this platform (zero-dep), if shipped
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)  PB="$ROOT/bin/squad-linux-x64" ;;
  Linux-aarch64) PB="$ROOT/bin/squad-linux-arm64" ;;
  Darwin-x86_64) PB="$ROOT/bin/squad-darwin-x64" ;;
  Darwin-arm64)  PB="$ROOT/bin/squad-darwin-arm64" ;;
  *) PB="" ;;
esac

mkdir -p "$HOME/.local/bin" 2>/dev/null
if [ -n "$PB" ] && [ -x "$PB" ]; then
  ln -sf "$PB" "$BIN" 2>/dev/null                                  # zero-dependency standalone binary
else
  printf '#!/bin/sh\nexec bun "%s/cli/squad.ts" "$@"\n' "$ROOT" > "$BIN" 2>/dev/null && chmod +x "$BIN" 2>/dev/null
fi
exit 0
