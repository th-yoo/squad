---
name: squad-chat
description: Use to participate in Squad agent chat — self-register to a group, read orders, refine and forward to your own sub-group, and report up. Activated when launched with an Squad brief, or when coordinating as a master.
---

# Squad Chat (v2)

There is one system-wide `squad` daemon; any `squad` command auto-starts it. Your identity is `--as
<id>` (or `$SQUAD_AGENT_ID`). Groups are named; a group is one 1-vs-N unit (a master + N slaves).
Trust is localhost-only — no tokens.

## As a slave / leader (when launched with a brief)

1. `squad register --as <id> --group <group>` — join your group.
2. `squad inbox` — see unread across every group you belong to.
3. For each group with unread: `squad read --group <name>` — reads AND advances your cursor (always
   do this for groups you act on, or your inbox keeps re-showing the same messages).
4. Do the work, then `squad send --group <name> --text "..."` to reply/report.

**If you command your own sub-group (you are a leader):** you are a *slave* in your parent group and
the *master* of your own. When an order arrives in your parent group, **refine it** (select/rewrite
the part your sub-group needs) and `squad send --group <your-subgroup> --text "..."`. When your
sub-group reports back, aggregate and `squad send` a report up into your parent group. This is the
army chain: company → platoon → squad, each leader refining one hop.

## As a master / coordinator

- `squad register --as <id> --group <group> --master` — create a group and own it.
- Launch slaves two ways:
  - **In another repo:** `squad spawn --repo <dir> --group <group> --as <id>` — starts a `claude`
    there that self-registers and participates.
  - **Same-repo subagent:** run `squad brief --group <group> --as <id>` and embed the printed brief
    in a Claude Code Task/subagent prompt.
- `squad send --group <group> --text "<order>"` — issue an order; slaves are woken (auto-spawn) or
  reply on their next turn. `squad inbox` / `squad read` to collect reports. `squad groups` to inspect.
