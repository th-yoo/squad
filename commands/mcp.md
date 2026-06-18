---
description: Install or remove the account-wide squad MCP server (~/.claude.json)
allowed-tools: Bash(squad:*)
argument-hint: <install|uninstall>
---
Run `squad mcp $ARGUMENTS`.
- `install` adds a user-scope squad SSE MCP server to `~/.claude.json` with header
  `X-Squad-Agent: ${SQUAD_AGENT_ID}`, so every claude session has the squad tools — identifying as that
  session's `$SQUAD_AGENT_ID` (set it with the `sq <name>` shell function; `squad shell-init` prints it).
- `uninstall` removes it.

One-time setup. Newly-opened sessions pick it up. Report the path written.
