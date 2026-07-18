// src/gateway/index.ts
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import type { Run } from "../pty.ts";
import type { ChannelRoute, GatewayConfig } from "./types.ts";
import { channelForCwd, deriveRoute, parseGatewayConfig, routeForChannel } from "./config.ts";
import { readNew } from "./tail.ts";
import { renderLine, summarizeToolUse } from "./render.ts";
import { buildHookApp, type HookEvent } from "./hookServer.ts";
import { capturePane, injectPrompt, isBusy, sessionExists, spawnClaudeSession, tmuxRun, waitForPrompt } from "./spawn.ts";
import { chunkText, makeBoltSlack, shouldBridge, type AssistantInbound, type AssistantThreadStarted, type InboundMsg, type SlackPort } from "./slack.ts";
import { parseState, serializeState, type GatewayState } from "./state.ts";
import { listSessionsFs, sessionPromptsFs } from "./sessions.ts";
import { listRooms, resolveAssistantRoom, routeForRoom, type Dest } from "./routing.ts";

const HELP_TEXT = [
  "*slack-gateway commands*",
  "`!help` — this list",
  "`!auto` — toggle tool auto-approve (on = run tools without asking; off = 🔐 approve each)",
  "`!history` — list recent prompts; `!history <n>` re-sends one",
  "`!new` — start a fresh session for this room; `!new <path>` — create a project at <path> + open CC there",
  "`!resume` — list past sessions (🟢 marks the live one); `!resume <n>` continues one",
  "`!status` — post the live session's id + label and a pane snapshot",
  "`!stop` (or `!esc`) — interrupt the current task (sends Esc)",
  "`!mode` — cycle permission mode (Shift+Tab), reports the new mode",
  "`!keys <k> …` — send raw keys, e.g. `!keys 1`, `!keys Down Down Enter`, `!keys C-c`",
  "`!use <room>` — (DM only) point this assistant thread at a project",
  "",
  "Any message without `!` goes to claude as a prompt — including `/slash` commands and skills.",
  "When a 🔐 tool approval is pending, a bare `y`/`n` answers it.",
].join("\n");

export interface GatewayDeps {
  cfg: GatewayConfig;
  slack: SlackPort;
  run: Run;
  loadStateRaw(): string | null;
  saveStateRaw(raw: string): void;
  sleep(ms: number): Promise<void>;
  pollMs: number;
  promptTimeoutMs: number;
  approvalTimeoutMs: number; // how long a PreToolUse hook waits for a Slack y/n before defaulting to deny
  listSessions(workdir: string): Array<{ id: string; label: string }>; // past CC sessions, most-recent-first
  listSessionPrompts(workdir: string, sessionId: string): string[]; // one session's user prompts, in order
  home?: string; // for expanding ~ in `!new <path>` (defaults to $HOME)
  persistProject?(workdir: string): void; // append a `!new`-created project to the config file so it survives restart
}

export function createGateway(deps: GatewayDeps) {
  const { cfg, slack, run } = deps;
  const state: GatewayState = parseState(deps.loadStateRaw());
  const save = () => deps.saveStateRaw(serializeState(state));
  let timer: ReturnType<typeof setInterval> | null = null;
  // A gateway-spawned session's PreToolUse hook blocks here until the user answers y/n for that
  // ROOM (or the timeout denies). Room-keyed so a y/n from either surface (channel or DM) answers it.
  const pendingApprovals = new Map<string, (d: "allow" | "deny") => void>();
  // Last `!resume` / `!history` listing per ROOM, so `<n>` maps back to a session id / prompt
  // regardless of which surface listed it.
  const resumeLists = new Map<string, string[]>();
  const historyLists = new Map<string, string[]>();

  // A room's current mirror destination: whichever surface last spoke to it. Absent ⇒ its channel
  // (today's behavior — nothing changes for channel-only use). Set on every inbound; last-surface-wins
  // so a room's turn output + indicator + 🔐 all land in one place (never a double-post). In-memory:
  // re-derived on the next message after a restart.
  const roomDest = new Map<string, Dest>();
  const destForRoom = (room: string, fallbackChannel: string): Dest =>
    roomDest.get(room) ?? { kind: "channel", channel: fallbackChannel };
  const sinkPost = (d: Dest, text: string): Promise<string> =>
    d.kind === "channel" ? slack.post(d.channel, text) : slack.postThread(d.imChannel, d.threadTs, text);
  const sinkUpdate = (d: Dest, ts: string, text: string): Promise<void> =>
    d.kind === "channel" ? slack.update(d.channel, ts, text) : slack.updateThread(d.imChannel, ts, text);
  // Sink-signature per session, to reset the tool batch when a room's destination flips mid-stream
  // (a channel ts can't be `update`d in a DM thread and vice-versa) — starts a fresh message there.
  const lastSink = new Map<string, string>();
  const sinkSig = (d: Dest): string => d.kind === "channel" ? `c:${d.channel}` : `d:${d.imChannel}:${d.threadTs}`;

  async function pumpOnce(sessionId: string): Promise<void> {
    const b = state.bindings[sessionId];
    if (!b) return;
    const room = routeForChannel(cfg, b.channel)?.room;
    const dest = room ? destForRoom(room, b.channel) : { kind: "channel" as const, channel: b.channel };
    // If the room's destination flipped since the last pump (channel↔DM), the in-progress tool
    // message lives in the other surface and can't be updated here — start a fresh one.
    if (lastSink.get(sessionId) !== sinkSig(dest)) { b.toolLines = []; b.toolMsgTs = null; lastSink.set(sessionId, sinkSig(dest)); }
    let r;
    try { r = await readNew(b.transcriptPath, b.offset); } catch { return; } // transcript gone — keep binding, retry later
    if (r.offset === b.offset && r.lines.length === 0) return;
    // Post FIRST, advance the offset LAST. A mid-batch Slack failure (rate limit, WSS blip) leaves
    // the offset where it was, so the next pump re-reads and re-posts the batch — a duplicated
    // message beats a silently dropped one in a mirror. Batch state snapshot restores the per-turn
    // tool message so the retry doesn't double-append lines.
    const snapshot = { toolLines: [...b.toolLines], toolMsgTs: b.toolMsgTs };
    try {
      for (const line of r.lines) {
        for (const a of renderLine(line)) {
          if (a.type === "text") {
            for (const c of chunkText(a.text)) await sinkPost(dest, c);
            b.toolLines = []; b.toolMsgTs = null; // prose ends the current tool batch
          } else {
            b.toolLines.push(a.line);
            let body = b.toolLines.join("\n");
            if (body.length > 3900) { b.toolLines = [a.line]; b.toolMsgTs = null; body = a.line; } // roll over at Slack's limit
            if (b.toolMsgTs === null) b.toolMsgTs = await sinkPost(dest, body);
            else await sinkUpdate(dest, b.toolMsgTs, body);
          }
        }
      }
    } catch (err) {
      b.toolLines = snapshot.toolLines; b.toolMsgTs = snapshot.toolMsgTs; // offset untouched → retried
      throw err;
    }
    b.offset = r.offset;
    save();
  }

  // One in-flight pump per session, chained rather than dropped: a timer-driven pumpAll and a
  // Stop/Notification-hook pump for the SAME session can otherwise both be suspended mid-`await
  // slack.post/update`, reading the same b.offset and interleaving toolLines/toolMsgTs/offset
  // mutations — duplicated or corrupted tool messages. Queuing each call behind the session's
  // pending promise makes pumpOnce runs strictly serial while still giving every caller the
  // settled result (including a rethrown pumpOnce error, which the Stop handler depends on).
  const pumping = new Map<string, Promise<void>>();
  function pump(sessionId: string): Promise<void> {
    const prev = pumping.get(sessionId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(() => pumpOnce(sessionId));
    const settled = next.finally(() => { if (pumping.get(sessionId) === settled) pumping.delete(sessionId); });
    pumping.set(sessionId, settled);
    settled.catch(() => {}); // next's rejection is delivered to callers via the returned promise; settled must not surface as unhandled
    return next;
  }

  async function pumpAll(): Promise<void> {
    for (const id of Object.keys(state.bindings)) {
      try { await pump(id); } catch { /* one session's Slack failure must not starve the others */ }
      try { await updateWorking(id); } catch { /* the working indicator is best-effort */ }
    }
  }

  // Typing indicator: a single evolving reaction on the message that triggered the turn, rather than
  // a posted status message — so the channel stays clean (Slack has no native bot-typing in
  // channels). Lifecycle: 👀 received → ⏳ working → ✅ done (❌ on failure). Keyed by channel — one
  // active turn per room. Only Slack-originated messages (those with a ts) are decorated.
  const turnReaction = new Map<string, { ts: string; emoji: string }>(); // channel → current reaction
  async function swapReaction(channel: string, ts: string, emoji: string, terminal: boolean): Promise<void> {
    const cur = turnReaction.get(channel);
    if (cur?.ts === ts && cur.emoji === emoji) return; // already showing it — idempotent across polls
    if (cur?.ts === ts) await slack.unreact(channel, ts, cur.emoji).catch(() => {}); // drop the old emoji
    if (terminal) turnReaction.delete(channel); else turnReaction.set(channel, { ts, emoji });
    await slack.react(channel, ts, emoji).catch(() => {});
  }

  // Poll-driven, mirroring the busy→idle edge: once busy is observed the reaction advances to ⏳,
  // and when the pane returns to idle it settles on ✅. A turn too fast to catch a busy poll simply
  // stays at 👀 (same limitation the old posted status had — it only appeared once busy was seen).
  // DM surface: whether the real setStatus "thinking…" indicator is currently shown for a thread.
  const dmStatusOn = new Set<string>(); // "imChannel:threadTs"
  async function updateWorking(sessionId: string): Promise<void> {
    const b = state.bindings[sessionId];
    if (!b) return;
    const room = routeForChannel(cfg, b.channel)?.room;
    if (!room) return;
    const dest = destForRoom(room, b.channel);
    if (dest.kind === "dm") {
      // Real animated status: set while the pane is busy, cleared ("") when it goes idle.
      const key = `${dest.imChannel}:${dest.threadTs}`;
      const busy = isBusy(capturePane(run, room));
      if (busy && !dmStatusOn.has(key)) { dmStatusOn.add(key); await slack.setAssistantStatus(dest.imChannel, dest.threadTs, "claude is working…"); }
      else if (!busy && dmStatusOn.has(key)) { dmStatusOn.delete(key); await slack.setAssistantStatus(dest.imChannel, dest.threadTs, ""); }
      return;
    }
    // Channel surface: the evolving reaction on the triggering message.
    const turn = turnReaction.get(dest.channel);
    if (!turn) return; // nothing to decorate (no Slack-originated message drives this turn)
    const busy = isBusy(capturePane(run, room));
    if (busy && turn.emoji === "eyes") await swapReaction(dest.channel, turn.ts, "hourglass_flowing_sand", false);
    else if (!busy && turn.emoji === "hourglass_flowing_sand") await swapReaction(dest.channel, turn.ts, "white_check_mark", true);
  }

  // Awaited by buildHookApp — deterministic ordering (a Stop's pump completes before the hook
  // response); the hook shims' curl --max-time bounds real-session wait. Errors are best-effort.
  // A PreToolUse call returns a JSON permission-decision string (sent back to Claude Code); every
  // other event returns void (→ {ok:true}).
  async function onHook(e: HookEvent): Promise<void | string> {
    try {
      // PreToolUse: relay the tool request to Slack and BLOCK until the user answers (only fires for
      // gateway-spawned sessions — the shim self-skips otherwise). Returns the permission decision.
      if (e.hook_event_name === "PreToolUse") {
        const b = state.bindings[e.session_id];
        if (!b) return; // not a bridged session → {ok}, which CC ignores → its normal permission flow
        if (state.autoApprove[b.channel]) // `!auto on` — run tools without asking (per-project, channel-keyed)
          return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } });
        const room = routeForChannel(cfg, b.channel)?.room ?? b.channel;
        const dest = destForRoom(room, b.channel);
        const tool = e.tool_name ?? "a tool";
        const detail = summarizeToolUse(tool, (e.tool_input ?? {}) as Record<string, unknown>);
        await sinkPost(dest, `🔐 claude wants to run *${tool}*${detail ? `: ${detail}` : ""}\nReply \`y\` to allow or \`n\` to deny.`);
        const decision = await new Promise<"allow" | "deny">((resolve) => {
          let timer: ReturnType<typeof setTimeout>;
          const decide = (d: "allow" | "deny") => {
            clearTimeout(timer);
            if (pendingApprovals.get(room) === decide) pendingApprovals.delete(room);
            resolve(d);
          };
          timer = setTimeout(() => decide("deny"), deps.approvalTimeoutMs);
          pendingApprovals.get(room)?.("deny"); // supersede any stale pending approval on this room
          pendingApprovals.set(room, decide);
        });
        return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision } });
      }
      if (e.hook_event_name === "SessionStart" && e.transcript_path && e.cwd) {
        const channel = channelForCwd(cfg, e.cwd);
        if (!channel) return;
        const room = routeForChannel(cfg, channel)?.room;
        if (room) state.lastSession[room] = e.session_id; // remember the latest for auto-continue
        if (!state.bindings[e.session_id]) {
          let size = 0;
          try { size = statSync(e.transcript_path).size; } catch { /* not written yet */ }
          state.bindings[e.session_id] = { channel, transcriptPath: e.transcript_path, offset: size, toolLines: [], toolMsgTs: null };
        }
        save();
      } else if (e.hook_event_name === "Stop") {
        // Reset the batch ONLY on success: a failed pump restored its pre-attempt snapshot so the
        // retry can `update` the same ⚡ message — wiping here would fragment the turn into two.
        try {
          await pump(e.session_id);
          const b = state.bindings[e.session_id];
          if (b) { b.toolLines = []; b.toolMsgTs = null; save(); }
        } catch { /* offset unadvanced — next pumpAll retries the flush */ }
      } else if (e.hook_event_name === "Notification") {
        const b = state.bindings[e.session_id];
        if (!b) return;
        const room = routeForChannel(cfg, b.channel)?.room ?? "";
        const dest = destForRoom(room, b.channel);
        const snap = capturePane(run, room).split("\n").slice(-30).join("\n").trim().slice(-3000); // stay under Slack's limit
        await sinkPost(dest, `🔔 ${e.message ?? "session needs attention"}\n\`\`\`\n${snap}\n\`\`\``);
      }
    } catch { /* mirroring is best-effort */ }
  }

  async function deliverInbound(route: ChannelRoute, m: InboundMsg): Promise<void> {
    const dest = destForRoom(route.room, m.channelName); // where notices for THIS turn go (channel or DM)
    try {
      // Spawn if the session is gone; otherwise adopt whatever is there (a session the user started,
      // or a daemon-restart remnant) — never kill it. Injection targets the pane by session name.
      // Auto-continue: if this room had a prior session still on disk, resume it instead of starting
      // fresh — so the conversation survives tmux/gateway/mac restarts.
      if (!sessionExists(run, route.room)) {
        const last = state.lastSession[route.room];
        const resumable = last && deps.listSessions(route.workdir).some((s) => s.id === last);
        spawnClaudeSession(run, route.room, route.workdir, resumable ? ["--resume", last!] : []);
      }
      // If claude is mid-task, the message isn't entered yet — it waits for the turn to finish. Tell
      // the user so it doesn't look lost (once; the mirrored output shows when it actually runs).
      if (isBusy(capturePane(run, route.room)))
        await sinkPost(dest, "⏳ claude is working — your message is queued and will run when the current task finishes");
      // Wait for claude to be idle at its input box before injecting: for a fresh spawn this rides out
      // startup (incl. MCP-server loading) and any trust dialog; for an adopted session it avoids
      // typing into a mid-generation turn.
      if (!(await waitForPrompt(run, route.room, deps.promptTimeoutMs, deps.sleep)))
        throw new Error(`claude in ${route.room} not ready`);
      // Direct, clean injection — no squad framing, so claude answers in plain text (mirrored via the
      // transcript) rather than trying to reply through squad's CLI.
      if (!(await injectPrompt(run, route.room, m.text, deps.sleep)))
        throw new Error(`could not submit message to ${route.room}`);
    } catch (err) {
      // Channel surface marks the failed message ❌; DM surface has no message ts, so the ⚠️ text +
      // cleared status carry it. Clear any DM "thinking…" that was set for this room.
      if (dest.kind === "channel") { if (m.ts) void swapReaction(m.channelName, m.ts, "x", true).catch(() => {}); }
      else { dmStatusOn.delete(`${dest.imChannel}:${dest.threadTs}`); void slack.setAssistantStatus(dest.imChannel, dest.threadTs, "").catch(() => {}); }
      // the fallback post can itself fail (bot not in channel, Slack outage) — nothing left to tell
      try { await sinkPost(dest, `⚠️ delivery failed: ${String((err as Error).message)}`); } catch { /* swallowed */ }
    }
  }

  // Serialize deliveries per room. Any path that injects — a normal message, a fast second message,
  // OR a control-command re-send (`!history <n>`) — MUST go through here, or two injectPrompt runs on
  // the same pane interleave and corrupt claude's input (stuck box). Self-cleaning promise chain.
  const inbound = new Map<string, Promise<void>>();
  function enqueueDelivery(route: ChannelRoute, m: InboundMsg): Promise<void> {
    const prev = inbound.get(route.room) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(() => deliverInbound(route, m));
    const settled = next.finally(() => { if (inbound.get(route.room) === settled) inbound.delete(route.room); });
    inbound.set(route.room, settled);
    settled.catch(() => {}); // rejection reaches callers via `next`; `settled` must not surface as unhandled
    return next;
  }

  // `!new <path>`: create the directory if missing, register it as a project at runtime (room +
  // #cc-<room> channel), persist it to the config file so it survives a restart, and provision the
  // channel. Idempotent — an already-configured path just returns its existing route. The caller
  // then opens a fresh CC pane there. Returns the route, or an error string for a bad path.
  async function createProject(pathArg: string): Promise<{ channel: string; route: ChannelRoute } | { error: string }> {
    if (!/^[~/]/.test(pathArg)) return { error: `\`${pathArg}\` — use an absolute path or \`~/…\`` };
    const home = deps.home ?? process.env.HOME ?? homedir();
    const d = deriveRoute(pathArg, home);
    if (!d) return { error: `couldn't derive a room name from \`${pathArg}\`` };
    const existing = cfg.channels[d.channel];
    if (existing) return { channel: d.channel, route: existing }; // already a project
    try { mkdirSync(d.route.workdir, { recursive: true }); } catch (e) { return { error: `mkdir failed: ${String((e as Error).message)}` }; }
    cfg.channels[d.channel] = d.route; // register for routing immediately (channelForCwd/routeForChannel see it)
    try { deps.persistProject?.(d.route.workdir); } catch { /* config-file write is best-effort */ }
    try { await slack.ensureChannel(d.channel); } catch { /* channel provisioning best-effort (DM surface works without it) */ }
    return { channel: d.channel, route: d.route };
  }

  // `!new` (no path): abandon the room's current session and start clean — kill any live pane and
  // drop its remembered session so the next message spawns a FRESH claude (no --resume auto-continue).
  function freshSession(room: string): void {
    if (sessionExists(run, room)) run(["kill-session", "-t", `=${room}`]);
    delete state.lastSession[room];
    save();
  }

  // One in-flight handleInbound body per ROOM, chained rather than run concurrently (same
  // promise-chain-per-key pattern as `pumping` above): a second message arriving during the
  // first's spawn + waitForPrompt window (up to promptTimeoutMs, 15s in prod) would otherwise see
  // sessionExists() === true and take the adopt path, sending immediately into a not-yet-ready
  // claude TUI (keystroke loss) — and two simultaneous first messages would double-spawn. Route
  // resolution (shouldBridge/routeForChannel drops) needs no serialization, so it runs before the
  // chain and returns early. Self-cleans the map entry via `settled` once the chain drains, and
  // pins a no-op `.catch` on `settled` so the cleanup promise itself never surfaces as an
  // unhandled rejection (mirrors `pumping`'s handling exactly).
  // `!`-prefixed control commands map to raw keystrokes, sent immediately (bypassing the idle-gate
  // and the inbound serialization chain) so they can interrupt or drive a busy TUI. Everything else
  // is a normal prompt. tmux key NAMES here (Escape/BTab/…), not `-l` literal text.
  async function handleControl(route: ChannelRoute, channel: string, dest: Dest, text: string): Promise<void> {
    const room = route.room;
    const reply = (t: string) => sinkPost(dest, t); // acks go to the surface the command came from
    const [cmd, ...args] = text.slice(1).trim().split(/\s+/);
    const c = (cmd ?? "").toLowerCase();
    const noSession = `⚠️ no live \`${room}\` session yet — send a message to start one`;
    if (c === "help" || c === "") { await reply(HELP_TEXT); return; }
    if (c === "auto") {
      const on = args[0] ? /^(on|yes|1|true)$/i.test(args[0]) : !state.autoApprove[channel]; // toggle if no arg
      state.autoApprove[channel] = on; save(); // per-project toggle, keyed by the config channel (shared across surfaces)
      if (on) pendingApprovals.get(room)?.("allow"); // unblock a currently-waiting 🔐, if any
      await reply(on
        ? "✅ auto-approve ON — tools run without asking (`!auto off` to require approval)"
        : "🔐 auto-approve OFF — I'll ask before each tool");
      return;
    }
    if (c === "history") {
      const sid = state.lastSession[room];
      if (!sid) { await reply(`no history yet for \`${room}\` — send a message first`); return; }
      if (args[0] && /^\d+$/.test(args[0])) { // re-send prompt n
        const list = historyLists.get(room);
        const n = parseInt(args[0], 10);
        if (!list || n < 1 || n > list.length) { await reply("run `!history` first to list, then `!history <n>`"); return; }
        const text = list[n - 1]!;
        await reply(`↩️ re-sending: ${text.slice(0, 80)}`);
        await enqueueDelivery(route, { channelName: channel, user: "", text }); // serialized like a normal message
        return;
      }
      const prompts = deps.listSessionPrompts(route.workdir, sid).slice(-10); // last 10
      if (!prompts.length) { await reply("no prompts in this session yet"); return; }
      historyLists.set(room, prompts);
      await reply([`*recent prompts in \`${room}\`* — \`!history <n>\` to re-send:`, ...prompts.map((p, i) => `${i + 1}. ${p.slice(0, 70)}`)].join("\n"));
      return;
    }
    if (c === "resume") {
      if (args[0] && /^\d+$/.test(args[0])) { // pick one from the last listing
        const ids = resumeLists.get(room);
        const n = parseInt(args[0], 10);
        if (!ids || n < 1 || n > ids.length) { await reply("run `!resume` first to list, then `!resume <n>`"); return; }
        const id = ids[n - 1]!;
        if (sessionExists(run, room)) run(["kill-session", "-t", `=${room}`]); // no concurrent resume → corruption
        spawnClaudeSession(run, room, route.workdir, ["--resume", id]);
        if (!(await waitForPrompt(run, room, deps.promptTimeoutMs, deps.sleep))) { await reply("⚠️ resumed session didn't reach the prompt"); return; }
        state.lastSession[room] = id; save();
        await reply(`▶️ resumed session ${n} — send a message to continue it`);
        return;
      }
      const sessions = deps.listSessions(route.workdir); // list
      if (!sessions.length) { await reply(`no past sessions for \`${room}\``); return; }
      resumeLists.set(room, sessions.map((s) => s.id));
      const live = state.lastSession[room]; // the currently-tracked (live) session for this room
      const rows = sessions.map((s, i) => `${i + 1}. ${s.id === live ? "🟢 " : ""}${s.label}${s.id === live ? "  ← current" : ""}`);
      await reply([`*recent \`${room}\` sessions* — reply \`!resume <n>\` (🟢 = live):`, ...rows].join("\n"));
      return;
    }
    if (c === "status") {
      if (!sessionExists(run, room)) { await reply(noSession); return; }
      // Head the snapshot with which session is live — the room's tracked session id + its label.
      const sid = state.lastSession[room];
      const label = sid ? (deps.listSessions(route.workdir).find((s) => s.id === sid)?.label ?? "(label unavailable)") : null;
      const header = sid ? `🖥 \`${room}\` · session \`${sid.slice(0, 8)}\` · ${label}` : `🖥 \`${room}\` · (no tracked session)`;
      const snap = capturePane(run, room).split("\n").slice(-30).join("\n").trim().slice(-3000);
      await reply(`${header}\n\`\`\`\n${snap}\n\`\`\``);
      return;
    }
    if (c === "mode") {
      if (!sessionExists(run, room)) { await reply(noSession); return; }
      run(["send-keys", "-t", room, "BTab"]);
      await deps.sleep(250); // let the footer repaint
      const line = capturePane(run, room).split("\n").map((l) => l.trim()).reverse()
        .find((l) => /mode on|accept edits|bypass/i.test(l)) ?? "mode changed";
      await reply(`🔀 ${line.split("·")[0]!.trim()}`);
      return;
    }
    if (c === "new") {
      if (args[0]) { // `!new <path>` — create a project + open CC there
        const res = await createProject(args[0]);
        if ("error" in res) { await reply(`⚠️ ${res.error}`); return; }
        if (!sessionExists(run, res.route.room)) spawnClaudeSession(run, res.route.room, res.route.workdir); // open CC fresh
        await reply(`🆕 \`${res.route.workdir}\` → room \`${res.route.room}\` (#${res.channel}) — CC is starting; send a message`);
        return;
      }
      freshSession(room); // `!new` — fresh session for THIS room
      await reply(`🆕 fresh session for \`${room}\` — send a message to start it`);
      return;
    }
    // key commands (usage/unknown errors need no live session)
    let keys: string[] | null = null;
    let confirm = "";
    if (c === "stop" || c === "esc") { keys = ["Escape"]; confirm = "⏹ sent Esc — interrupting the current task"; }
    else if (c === "keys") {
      if (!args.length) { await reply("usage: `!keys <key> [key …]` — e.g. `!keys 1` or `!keys Down Enter`"); return; }
      keys = args; confirm = `⌨️ sent: ${args.join(" ")}`;
    } else { await reply(`⚠️ unknown command \`!${cmd}\` — try \`!help\``); return; }
    if (!sessionExists(run, room)) { await reply(noSession); return; }
    run(["send-keys", "-t", room, ...keys]);
    await reply(confirm);
  }

  function handleInbound(m: InboundMsg): Promise<void> {
    if (!shouldBridge(m, cfg.allowUsers)) return Promise.resolve(); // whole event — subtype/bot_id filtering is live here
    const route = routeForChannel(cfg, m.channelName);
    if (!route) return Promise.resolve();
    // A channel message claims this room's mirror destination — replies + indicator go here.
    const dest: Dest = { kind: "channel", channel: m.channelName };
    roomDest.set(route.room, dest);
    // Control commands (!help/!auto/!history/!resume/!status/!mode/!stop/!keys) — no prompt injection.
    if (m.text.trim().startsWith("!")) return handleControl(route, m.channelName, dest, m.text.trim());
    // If a tool approval is pending on this room, a bare y/n answers it (not a new prompt).
    const pending = pendingApprovals.get(route.room);
    if (pending) {
      const t = m.text.trim().toLowerCase();
      if (/^(y|yes|allow|approve|ok|1)$/.test(t)) { pending("allow"); return Promise.resolve(); }
      if (/^(n|no|deny|reject|3)$/.test(t)) { pending("deny"); return Promise.resolve(); }
      // anything else → fall through and treat it as a normal new prompt
    }
    if (m.ts) void swapReaction(m.channelName, m.ts, "eyes", false).catch(() => {}); // 👀 acknowledge receipt
    return enqueueDelivery(route, m);
  }

  // Assistant DM surface: a message in the bot's DM thread. Resolves to a project (hybrid routing),
  // claims that room's destination for the thread, and reuses the same delivery + mirroring path — so
  // replies stream back into the thread with the real setStatus "thinking…" indicator.
  async function handleAssistantInbound(m: AssistantInbound): Promise<void> {
    if (!(cfg.allowUsers.includes("*") || cfg.allowUsers.includes(m.user))) return;
    const dest: Dest = { kind: "dm", imChannel: m.imChannel, threadTs: m.threadTs };
    const reply = (t: string) => sinkPost(dest, t);
    const threadKey = `${m.imChannel}:${m.threadTs}`;
    const text = m.text.trim();
    // `!new <path>` creates a project + opens CC there, then points THIS thread at it. DM-only binding.
    const newArg = /^!new\b/i.test(text) ? text.slice(1).trim().split(/\s+/)[1] : undefined;
    if (newArg) {
      const res = await createProject(newArg);
      if ("error" in res) { await reply(`⚠️ ${res.error}`); return; }
      state.dmThreads[threadKey] = { imChannel: m.imChannel, threadTs: m.threadTs, room: res.route.room }; save();
      roomDest.set(res.route.room, dest);
      if (!sessionExists(run, res.route.room)) spawnClaudeSession(run, res.route.room, res.route.workdir);
      void slack.setAssistantTitle(m.imChannel, m.threadTs, res.route.room).catch(() => {});
      await reply(`🆕 \`${res.route.workdir}\` → room \`${res.route.room}\` — this thread now drives it; send a message`);
      return;
    }
    // `!use <room>` sets this thread's current project (the hybrid-routing fallback). DM-only.
    if (/^!use\b/i.test(text)) {
      const want = text.slice(1).trim().split(/\s+/)[1]?.toLowerCase();
      const rr = want ? routeForRoom(cfg, want) : null;
      if (!rr) { void reply(`usage: \`!use <room>\` — one of: ${listRooms(cfg).map((r) => `\`${r.route.room}\``).join(", ") || "(none configured)"}`); return Promise.resolve(); }
      state.dmThreads[threadKey] = { imChannel: m.imChannel, threadTs: m.threadTs, room: rr.route.room }; save();
      void slack.setAssistantTitle(m.imChannel, m.threadTs, rr.route.room).catch(() => {});
      void reply(`📌 this thread now drives \`${rr.route.room}\``);
      return Promise.resolve();
    }
    // Resolve target room: viewed channel (context) → this thread's `!use` selection → default.
    const selectedRoom = state.dmThreads[threadKey]?.room;
    const rr = resolveAssistantRoom(cfg, { contextChannelName: m.contextChannelName, selectedRoom });
    if (!rr) { void reply("no projects are configured for this gateway"); return Promise.resolve(); }
    // Remember the resolution + claim the room's destination for this thread.
    state.dmThreads[threadKey] = { imChannel: m.imChannel, threadTs: m.threadTs, room: rr.route.room }; save();
    roomDest.set(rr.route.room, dest);
    void slack.setAssistantTitle(m.imChannel, m.threadTs, rr.route.room).catch(() => {});
    // Other `!`-commands run against the resolved room, replying into this thread.
    if (text.startsWith("!")) return handleControl(rr.route, rr.channel, dest, text);
    // Pending 🔐 for this room? a bare y/n from the DM answers it.
    const pending = pendingApprovals.get(rr.route.room);
    if (pending) {
      const t = text.toLowerCase();
      if (/^(y|yes|allow|approve|ok|1)$/.test(t)) { pending("allow"); return Promise.resolve(); }
      if (/^(n|no|deny|reject|3)$/.test(t)) { pending("deny"); return Promise.resolve(); }
    }
    return enqueueDelivery(rr.route, { channelName: rr.channel, user: m.user, text });
  }

  // Assistant thread opened: offer one suggested prompt per configured project + a `!use` hint.
  async function handleAssistantStart(m: AssistantThreadStarted): Promise<void> {
    const rooms = listRooms(cfg);
    if (!rooms.length) return;
    const prompts = rooms.map((r) => `Work on ${r.route.room}`);
    try {
      await slack.setSuggestedPrompts(m.imChannel, m.threadTs, prompts, "Pick a project (or `!use <room>`):");
    } catch { /* suggested prompts are best-effort */ }
  }

  return {
    hookApp: buildHookApp(onHook),
    handleInbound,
    handleAssistantInbound,
    handleAssistantStart,
    pumpAll,
    async start() {
      slack.onMessage((m) => { void handleInbound(m); });
      slack.onAssistantMessage((m) => { void handleAssistantInbound(m); });
      slack.onAssistantThreadStarted((m) => { void handleAssistantStart(m); });
      await slack.start();
      timer = setInterval(() => { void pumpAll(); }, deps.pollMs);
      timer.unref?.();
    },
    stop() { if (timer) clearInterval(timer); },
  };
}

// ---- production bootstrap ----
// Exported so cli/squad.ts can run it via dynamic import — same pattern as `squad serve` importing
// boot() — which also makes `squad gateway serve` work from the COMPILED binary (bun build --compile
// bundles literal dynamic imports; an exec-by-source-path would break under /$bunfs).
export async function gatewayMain(): Promise<void> {
  const home = process.env.SQUAD_HOME ?? `${process.env.HOME ?? homedir()}/.squad`;
  mkdirSync(home, { recursive: true });
  const cfgPath = `${home}/slack-gateway.json`;
  const statePath = `${home}/slack-gateway-state.json`;
  const cfg = parseGatewayConfig(existsSync(cfgPath) ? readFileSync(cfgPath, "utf8") : null, process.env.HOME ?? homedir());
  const bot = process.env.SLACK_BOT_TOKEN, app = process.env.SLACK_APP_TOKEN;
  if (!bot || !app) { console.error("slack-gateway: SLACK_BOT_TOKEN and SLACK_APP_TOKEN are required"); process.exit(1); }
  if (Object.keys(cfg.channels).length === 0) console.error(`slack-gateway: no channels mapped in ${cfgPath} — idling`);

  const slack = makeBoltSlack(bot, app);
  const gw = createGateway({
    cfg,
    slack,
    run: tmuxRun,
    loadStateRaw: () => (existsSync(statePath) ? readFileSync(statePath, "utf8") : null),
    saveStateRaw: (raw) => writeFileSync(statePath, raw),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    pollMs: 1000,
    promptTimeoutMs: 90_000, // a fresh claude can render nothing for 15-30s+ while it loads MCP servers
    approvalTimeoutMs: 240_000, // 4 min to answer a tool-approval in Slack before it auto-denies
    listSessions: (workdir) => listSessionsFs(process.env.HOME ?? homedir(), workdir),
    listSessionPrompts: (workdir, sid) => sessionPromptsFs(process.env.HOME ?? homedir(), workdir, sid),
    home: process.env.HOME ?? homedir(),
    persistProject: (workdir) => {
      // Append a `!new`-created workdir to the config's projects list so it's re-derived on restart.
      try {
        const j: any = existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, "utf8")) : {};
        const projects: string[] = Array.isArray(j.projects) ? j.projects : [];
        if (!projects.includes(workdir)) { projects.push(workdir); j.projects = projects; writeFileSync(cfgPath, JSON.stringify(j, null, 2)); }
      } catch (e) { console.error(`slack-gateway: could not persist project ${workdir}: ${String((e as Error).message)}`); }
    },
  });
  Bun.serve({ hostname: "127.0.0.1", port: cfg.port, fetch: gw.hookApp, idleTimeout: 0 });
  await gw.start();
  // Auto-provision configured channels (create-if-missing + self-join) now that the Slack client is
  // live. Per-channel failures are logged, not fatal — a scope gap on one channel shouldn't sink the rest.
  for (const name of Object.keys(cfg.channels)) {
    try { await slack.ensureChannel(name); }
    catch (e) { console.error(`slack-gateway: could not provision #${name}: ${String((e as Error).message)}`); }
  }
  console.log(`slack-gateway: hooks on 127.0.0.1:${cfg.port}, ${Object.keys(cfg.channels).length} channel(s)`);
}

if (import.meta.main) await gatewayMain();
