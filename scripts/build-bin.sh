#!/bin/sh
# Build standalone, zero-dependency `squad` binaries via `bun build --compile`.
# Output: bin/squad-<platform> (gitignored; ships with the plugin via the working-tree copy,
# same as node_modules). The plugin's SessionStart hook prefers these over the `bun` shim.
#
#   sh scripts/build-bin.sh        # host platform only (default)
#   sh scripts/build-bin.sh all    # all 4 targets (~100MB each; cross-compiles)
set -e
cd "$(dirname "$0")/.."
mkdir -p bin

host_target() {
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64)  echo linux-x64 ;;
    Linux-aarch64) echo linux-arm64 ;;
    Darwin-x86_64) echo darwin-x64 ;;
    Darwin-arm64)  echo darwin-arm64 ;;
    *) echo "" ;;
  esac
}
build() { echo "building bin/squad-$1 ..."; bun build cli/squad.ts --compile --target="bun-$1" --outfile "bin/squad-$1"; }

case "${1:-host}" in
  all) for t in linux-x64 linux-arm64 darwin-x64 darwin-arm64; do build "$t" || echo "  ($t failed)"; done ;;
  *)   t="$(host_target)"; [ -n "$t" ] || { echo "unknown host platform: $(uname -sm)"; exit 1; }; build "$t" ;;
esac
echo "done — binaries in bin/"
