# cc-gateway

An independent Bun project that is a **single OpenClaw plugin** (`cc-gateway`) bridging Slack ↔ real
interactive Claude Code in tmux, run as an **isolated OpenClaw instance** (`--profile ccacp`) so the
official OpenClaw gateway and `~/.openclaw` are never touched.

- **`acp-tmux` backend** (`src/runtime.ts`) — an `AcpRuntime` that spawns/adopts a `claude` tmux pane,
  injects prompts, and streams turn output parsed from the Claude Code transcript JSONL.
- **`!`-command hook** (`index.ts` + `src/commands.ts`) — `inbound_claim` handles `!help` / `!auto` /
  `!stop` / `!new` / `!resume <id>` / `!status` / `!keys` / `!mode`.
- Vendored from the squad bolt gateway: `src/{spawn,tail,render,sessions}.ts` (tmux + transcript).

Design/plan: `../docs/superpowers/specs/2026-07-19-openclaw-acp-tmux-gateway-design.md`,
`../docs/superpowers/plans/2026-07-19-openclaw-acp-tmux-gateway.md`, and `~/.claude/plans/validated-meandering-newt.md`.

## Runtime notes

- The OpenClaw gateway host is **Node** — `src/spawn.ts::tmuxRun` uses `node:child_process`. Do not
  reintroduce `Bun.*` globals into code that runs inside the gateway.
- The plugin loads as **raw TS** (`openclaw.extensions: ["./index.ts"]`); no build step. Verified
  against installed OpenClaw `2026.6.10` (openclaw#80503 silent-drop does not apply there).
- `node_modules/` must stay minimal (`@types/bun` only). Do **not** add `openclaw` as a dep — the
  gateway provides `openclaw/plugin-sdk` at runtime, and a vendored `openclaw` symlink/tree fails the
  `plugins install --link` safety scan.

## Setup (isolated profile — never touches ~/.openclaw)

```bash
bash scripts/ccacp-setup.sh   # setup profile, install @openclaw/slack + @openclaw/acpx-free path, link this plugin, patch config
```
Then configure the ccacp Slack account with the **Squad app** tokens (`~/.squad/slack-gateway.env`) and
resolve channel ids for the bindings (see `scripts/ccacp-setup.sh` comments).

**Slack-app coexistence:** the ccacp gateway and the old `com.squad.slack-gateway` both use the Squad
app (`A0BHRFSK66T`). Only one Socket Mode session per app — **stop the old gateway before running
ccacp**: `launchctl bootout gui/501/com.squad.slack-gateway`.

## Run

```bash
# foreground (dev): OPENCLAW_STATE_DIR=~/.openclaw-ccacp openclaw --profile ccacp gateway --port 19789
launchctl bootstrap gui/501 scripts/com.squad.ccacp.plist   # as a service
```

## Commands (in Slack)

| Command | Effect |
|---|---|
| `!help` | list commands |
| `!auto on\|off` | tool auto-approve via ACP `session/set_mode` (`auto` = approve-all) |
| `!stop` | interrupt the current turn (Esc) |
| `!new [path]` | fresh session — optionally in another directory (`~` ok, mkdir -p) |
| `!resume [id]` | list recent sessions / resume one |
| `!use [room]` | list configured rooms (`agents.list`) / switch the pane to one |
| `!status` | pane snapshot |
| `!keys <k>…` | raw tmux keys |
| `!mode` | cycle Claude Code permission mode (Shift+Tab) |

`tmux attach -t cc_<sessionKey>` to watch or take over the live claude pane.

## Installer

```
bun run installer            # TUI: ↑/↓ move · space toggle · i/u all · enter apply · q quit
bun scripts/installer.ts --status         # read-only state
bun scripts/installer.ts --install-all    # headless converge
bun scripts/installer.ts --uninstall-all
```

Manages the pieces that live outside this repo — each shown ●/○ and converged individually:
launchd service `com.squad.ccacp`, the `!auto` approve hook in `~/.claude/settings.json`
(PreToolUse → `hooks/acp-approve.sh`), the openclaw plugin link in `~/.openclaw-ccacp/openclaw.json`,
and (uninstall only) any running `cc_*` tmux panes. Mutated JSON files get a timestamped
`.bak-ccacp-*` backup next to them; config changes restart the gateway automatically. Slack app
tokens (`~/.squad/ccacp-slack.env`) and the profile's channel/binding config are not touched.

## Permission behavior (important)

In **`normal`** mode (default) a tool needing approval blocks **in the tmux pane**, invisible to Slack —
the turn will look "busy" and eventually time out with a message naming the cause. To avoid this: run
**`!auto on`** (approve-all), or `tmux attach` and approve in the pane. Per-tool interactive approval in
Slack is intentionally out of scope for v1.
