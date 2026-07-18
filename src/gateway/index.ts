// src/gateway/index.ts
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import type { Run } from "../pty.ts";
import type { ChannelRoute, GatewayConfig } from "./types.ts";
import { channelForCwd, parseGatewayConfig, routeForChannel } from "./config.ts";
import { readNew } from "./tail.ts";
import { renderLine, summarizeToolUse } from "./render.ts";
import { buildHookApp, type HookEvent } from "./hookServer.ts";
import { capturePane, injectPrompt, isBusy, sessionExists, spawnClaudeSession, tmuxRun, waitForPrompt } from "./spawn.ts";
import { chunkText, makeBoltSlack, shouldBridge, type InboundMsg, type SlackPort } from "./slack.ts";
import { parseState, serializeState, type GatewayState } from "./state.ts";
import { listSessionsFs, sessionPromptsFs } from "./sessions.ts";

const HELP_TEXT = [
  "*slack-gateway commands*",
  "`!help` — this list",
  "`!auto` — toggle tool auto-approve (on = run tools without asking; off = 🔐 approve each)",
  "`!history` — list recent prompts; `!history <n>` re-sends one",
  "`!resume` — list past sessions (🟢 marks the live one); `!resume <n>` continues one",
  "`!status` — post the live session's id + label and a pane snapshot",
  "`!stop` (or `!esc`) — interrupt the current task (sends Esc)",
  "`!mode` — cycle permission mode (Shift+Tab), reports the new mode",
  "`!keys <k> …` — send raw keys, e.g. `!keys 1`, `!keys Down Down Enter`, `!keys C-c`",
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
}

export function createGateway(deps: GatewayDeps) {
  const { cfg, slack, run } = deps;
  const state: GatewayState = parseState(deps.loadStateRaw());
  const save = () => deps.saveStateRaw(serializeState(state));
  let timer: ReturnType<typeof setInterval> | null = null;
  // A gateway-spawned session's PreToolUse hook blocks here until the user answers y/n in that
  // channel (or the timeout denies). One outstanding approval per channel.
  const pendingApprovals = new Map<string, (d: "allow" | "deny") => void>();
  // Last `!resume` listing per channel, so `!resume <n>` maps a number back to a session id.
  const resumeLists = new Map<string, string[]>();
  // Last `!history` listing per channel, so `!history <n>` maps a number back to a prompt.
  const historyLists = new Map<string, string[]>();

  async function pumpOnce(sessionId: string): Promise<void> {
    const b = state.bindings[sessionId];
    if (!b) return;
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
            for (const c of chunkText(a.text)) await slack.post(b.channel, c);
            b.toolLines = []; b.toolMsgTs = null; // prose ends the current tool batch
          } else {
            b.toolLines.push(a.line);
            let body = b.toolLines.join("\n");
            if (body.length > 3900) { b.toolLines = [a.line]; b.toolMsgTs = null; body = a.line; } // roll over at Slack's limit
            if (b.toolMsgTs === null) b.toolMsgTs = await slack.post(b.channel, body);
            else await slack.update(b.channel, b.toolMsgTs, body);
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
  async function updateWorking(sessionId: string): Promise<void> {
    const b = state.bindings[sessionId];
    if (!b) return;
    const turn = turnReaction.get(b.channel);
    if (!turn) return; // nothing to decorate (no Slack-originated message drives this turn)
    const room = routeForChannel(cfg, b.channel)?.room;
    if (!room) return;
    const busy = isBusy(capturePane(run, room));
    if (busy && turn.emoji === "eyes") await swapReaction(b.channel, turn.ts, "hourglass_flowing_sand", false);
    else if (!busy && turn.emoji === "hourglass_flowing_sand") await swapReaction(b.channel, turn.ts, "white_check_mark", true);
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
        if (state.autoApprove[b.channel]) // `!auto on` — run tools without asking
          return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } });
        const tool = e.tool_name ?? "a tool";
        const detail = summarizeToolUse(tool, (e.tool_input ?? {}) as Record<string, unknown>);
        await slack.post(b.channel, `🔐 claude wants to run *${tool}*${detail ? `: ${detail}` : ""}\nReply \`y\` to allow or \`n\` to deny.`);
        const decision = await new Promise<"allow" | "deny">((resolve) => {
          let timer: ReturnType<typeof setTimeout>;
          const decide = (d: "allow" | "deny") => {
            clearTimeout(timer);
            if (pendingApprovals.get(b.channel) === decide) pendingApprovals.delete(b.channel);
            resolve(d);
          };
          timer = setTimeout(() => decide("deny"), deps.approvalTimeoutMs);
          pendingApprovals.get(b.channel)?.("deny"); // supersede any stale pending approval on this channel
          pendingApprovals.set(b.channel, decide);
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
        const snap = capturePane(run, room).split("\n").slice(-30).join("\n").trim().slice(-3000); // stay under Slack's limit
        await slack.post(b.channel, `🔔 ${e.message ?? "session needs attention"}\n\`\`\`\n${snap}\n\`\`\``);
      }
    } catch { /* mirroring is best-effort */ }
  }

  async function deliverInbound(route: ChannelRoute, m: InboundMsg): Promise<void> {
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
        await slack.post(m.channelName, "⏳ claude is working — your message is queued and will run when the current task finishes");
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
      if (m.ts) void swapReaction(m.channelName, m.ts, "x", true).catch(() => {}); // 👀/⏳ → ❌ on the failed message
      // the fallback post can itself fail (bot not in channel, Slack outage) — nothing left to tell
      try { await slack.post(m.channelName, `⚠️ delivery failed: ${String((err as Error).message)}`); } catch { /* swallowed */ }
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
  async function handleControl(route: ChannelRoute, channel: string, text: string): Promise<void> {
    const room = route.room;
    const [cmd, ...args] = text.slice(1).trim().split(/\s+/);
    const c = (cmd ?? "").toLowerCase();
    const noSession = `⚠️ no live \`${room}\` session yet — send a message to start one`;
    if (c === "help" || c === "") { await slack.post(channel, HELP_TEXT); return; }
    if (c === "auto") {
      const on = args[0] ? /^(on|yes|1|true)$/i.test(args[0]) : !state.autoApprove[channel]; // toggle if no arg
      state.autoApprove[channel] = on; save();
      if (on) pendingApprovals.get(channel)?.("allow"); // unblock a currently-waiting 🔐, if any
      await slack.post(channel, on
        ? "✅ auto-approve ON — tools run without asking (`!auto off` to require approval)"
        : "🔐 auto-approve OFF — I'll ask before each tool");
      return;
    }
    if (c === "history") {
      const sid = state.lastSession[room];
      if (!sid) { await slack.post(channel, `no history yet for \`${room}\` — send a message first`); return; }
      if (args[0] && /^\d+$/.test(args[0])) { // re-send prompt n
        const list = historyLists.get(channel);
        const n = parseInt(args[0], 10);
        if (!list || n < 1 || n > list.length) { await slack.post(channel, "run `!history` first to list, then `!history <n>`"); return; }
        const text = list[n - 1]!;
        await slack.post(channel, `↩️ re-sending: ${text.slice(0, 80)}`);
        await enqueueDelivery(route, { channelName: channel, user: "", text }); // serialized like a normal message
        return;
      }
      const prompts = deps.listSessionPrompts(route.workdir, sid).slice(-10); // last 10
      if (!prompts.length) { await slack.post(channel, "no prompts in this session yet"); return; }
      historyLists.set(channel, prompts);
      await slack.post(channel, [`*recent prompts in \`${room}\`* — \`!history <n>\` to re-send:`, ...prompts.map((p, i) => `${i + 1}. ${p.slice(0, 70)}`)].join("\n"));
      return;
    }
    if (c === "resume") {
      if (args[0] && /^\d+$/.test(args[0])) { // pick one from the last listing
        const ids = resumeLists.get(channel);
        const n = parseInt(args[0], 10);
        if (!ids || n < 1 || n > ids.length) { await slack.post(channel, "run `!resume` first to list, then `!resume <n>`"); return; }
        const id = ids[n - 1]!;
        if (sessionExists(run, room)) run(["kill-session", "-t", `=${room}`]); // no concurrent resume → corruption
        spawnClaudeSession(run, room, route.workdir, ["--resume", id]);
        if (!(await waitForPrompt(run, room, deps.promptTimeoutMs, deps.sleep))) { await slack.post(channel, "⚠️ resumed session didn't reach the prompt"); return; }
        state.lastSession[room] = id; save();
        await slack.post(channel, `▶️ resumed session ${n} — send a message to continue it`);
        return;
      }
      const sessions = deps.listSessions(route.workdir); // list
      if (!sessions.length) { await slack.post(channel, `no past sessions for \`${room}\``); return; }
      resumeLists.set(channel, sessions.map((s) => s.id));
      const live = state.lastSession[room]; // the currently-tracked (live) session for this room
      const rows = sessions.map((s, i) => `${i + 1}. ${s.id === live ? "🟢 " : ""}${s.label}${s.id === live ? "  ← current" : ""}`);
      await slack.post(channel, [`*recent \`${room}\` sessions* — reply \`!resume <n>\` (🟢 = live):`, ...rows].join("\n"));
      return;
    }
    if (c === "status") {
      if (!sessionExists(run, room)) { await slack.post(channel, noSession); return; }
      // Head the snapshot with which session is live — the room's tracked session id + its label.
      const sid = state.lastSession[room];
      const label = sid ? (deps.listSessions(route.workdir).find((s) => s.id === sid)?.label ?? "(label unavailable)") : null;
      const header = sid ? `🖥 \`${room}\` · session \`${sid.slice(0, 8)}\` · ${label}` : `🖥 \`${room}\` · (no tracked session)`;
      const snap = capturePane(run, room).split("\n").slice(-30).join("\n").trim().slice(-3000);
      await slack.post(channel, `${header}\n\`\`\`\n${snap}\n\`\`\``);
      return;
    }
    if (c === "mode") {
      if (!sessionExists(run, room)) { await slack.post(channel, noSession); return; }
      run(["send-keys", "-t", room, "BTab"]);
      await deps.sleep(250); // let the footer repaint
      const line = capturePane(run, room).split("\n").map((l) => l.trim()).reverse()
        .find((l) => /mode on|accept edits|bypass/i.test(l)) ?? "mode changed";
      await slack.post(channel, `🔀 ${line.split("·")[0]!.trim()}`);
      return;
    }
    // key commands (usage/unknown errors need no live session)
    let keys: string[] | null = null;
    let confirm = "";
    if (c === "stop" || c === "esc") { keys = ["Escape"]; confirm = "⏹ sent Esc — interrupting the current task"; }
    else if (c === "keys") {
      if (!args.length) { await slack.post(channel, "usage: `!keys <key> [key …]` — e.g. `!keys 1` or `!keys Down Enter`"); return; }
      keys = args; confirm = `⌨️ sent: ${args.join(" ")}`;
    } else { await slack.post(channel, `⚠️ unknown command \`!${cmd}\` — try \`!help\``); return; }
    if (!sessionExists(run, room)) { await slack.post(channel, noSession); return; }
    run(["send-keys", "-t", room, ...keys]);
    await slack.post(channel, confirm);
  }

  function handleInbound(m: InboundMsg): Promise<void> {
    if (!shouldBridge(m, cfg.allowUsers)) return Promise.resolve(); // whole event — subtype/bot_id filtering is live here
    const route = routeForChannel(cfg, m.channelName);
    if (!route) return Promise.resolve();
    // Control commands (!help/!auto/!history/!resume/!status/!mode/!stop/!keys) — no prompt injection.
    if (m.text.trim().startsWith("!")) return handleControl(route, m.channelName, m.text.trim());
    // If a tool approval is pending on this channel, a bare y/n answers it (not a new prompt).
    const pending = pendingApprovals.get(m.channelName);
    if (pending) {
      const t = m.text.trim().toLowerCase();
      if (/^(y|yes|allow|approve|ok|1)$/.test(t)) { pending("allow"); return Promise.resolve(); }
      if (/^(n|no|deny|reject|3)$/.test(t)) { pending("deny"); return Promise.resolve(); }
      // anything else → fall through and treat it as a normal new prompt
    }
    if (m.ts) void swapReaction(m.channelName, m.ts, "eyes", false).catch(() => {}); // 👀 acknowledge receipt
    return enqueueDelivery(route, m);
  }

  return {
    hookApp: buildHookApp(onHook),
    handleInbound,
    pumpAll,
    async start() {
      slack.onMessage((m) => { void handleInbound(m); });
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
