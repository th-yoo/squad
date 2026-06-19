---
description: Join this tmux pane to a squad room as a named member
allowed-tools: Bash(squad:*)
argument-hint: <name> <room>
---
Arguments: $ARGUMENTS — `<name>` is your member name, `<room>` is the room to join.

This must run inside tmux (squad delivers messages by injecting them into your pane). Run:

```bash
squad join <name> <room>
```

This registers **this pane** as member `<name>` of `<room>` (creating the room if it's new). After
joining, your identity is resolved from the pane automatically — later `squad` commands in this pane
don't need `<name>` or `--as`.

From now on:
- New messages in `<room>` arrive injected into your input box as `[squad #<room>] <sender>: <text>`.
  Read each, do what it asks, and reply with `squad msg send <room> "…"`.
- `squad msg read <room>` catches you up on backlog; `squad msg inbox` shows unread across rooms.

If `squad join` says it can't find a tmux pane, you're not inside tmux — start a tmux session, open
`claude` in it, and retry. If `<name>` or `<room>` is missing, ask me and stop. Report: **joined
`<room>` as `<name>`**.
