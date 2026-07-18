// src/gateway/index.ts
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import type { Run } from "../pty.ts";
import type { ChannelRoute, GatewayConfig } from "./types.ts";
import { channelForCwd, parseGatewayConfig, routeForChannel } from "./config.ts";
import { readNew } from "./tail.ts";
import { renderLine, summarizeToolUse } from "./render.ts";
import { buildHookApp, type HookEvent } from "./hookServer.ts";
import { capturePane, injectPrompt, sessionExists, spawnClaudeSession, tmuxRun, waitForPrompt } from "./spawn.ts";
import { chunkText, makeBoltSlack, shouldBridge, type InboundMsg, type SlackPort } from "./slack.ts";
import { parseState, serializeState, type GatewayState } from "./state.ts";

const HELP_TEXT = [
  "*slack-gateway commands*",
  "`!help` — this list",
  "`!status` — post a snapshot of the current claude pane",
  "`!stop` (or `!esc`) — interrupt the current task (sends Esc)",
  "`!mode` — cycle permission mode (Shift+Tab)",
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
}

export function createGateway(deps: GatewayDeps) {
  const { cfg, slack, run } = deps;
  const state: GatewayState = parseState(deps.loadStateRaw());
  const save = () => deps.saveStateRaw(serializeState(state));
  let timer: ReturnType<typeof setInterval> | null = null;
  // A gateway-spawned session's PreToolUse hook blocks here until the user answers y/n in that
  // channel (or the timeout denies). One outstanding approval per channel.
  const pendingApprovals = new Map<string, (d: "allow" | "deny") => void>();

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
    }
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
        if (!state.bindings[e.session_id]) {
          let size = 0;
          try { size = statSync(e.transcript_path).size; } catch { /* not written yet */ }
          state.bindings[e.session_id] = { channel, transcriptPath: e.transcript_path, offset: size, toolLines: [], toolMsgTs: null };
          save();
        }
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
      if (!sessionExists(run, route.room)) spawnClaudeSession(run, route.room, route.workdir);
      // Always wait for the idle input box before injecting: for a fresh spawn this clears trust +
      // startup; for an adopted session it avoids typing into a mid-generation turn.
      if (!(await waitForPrompt(run, route.room, deps.promptTimeoutMs, deps.sleep)))
        throw new Error(`claude in ${route.room} not ready`);
      // Direct, clean injection — no squad framing, so claude answers in plain text (mirrored via the
      // transcript) rather than trying to reply through squad's CLI.
      if (!(await injectPrompt(run, route.room, m.text, deps.sleep)))
        throw new Error(`could not submit message to ${route.room}`);
    } catch (err) {
      // the fallback post can itself fail (bot not in channel, Slack outage) — nothing left to tell
      try { await slack.post(m.channelName, `⚠️ delivery failed: ${String((err as Error).message)}`); } catch { /* swallowed */ }
    }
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
  async function handleControl(room: string, channel: string, text: string): Promise<void> {
    const [cmd, ...args] = text.slice(1).trim().split(/\s+/);
    const c = (cmd ?? "").toLowerCase();
    if (c === "help" || c === "") { await slack.post(channel, HELP_TEXT); return; }
    if (c === "status") {
      if (!sessionExists(run, room)) { await slack.post(channel, `⚠️ no live \`${room}\` session yet — send a message to start one`); return; }
      const snap = capturePane(run, room).split("\n").slice(-30).join("\n").trim().slice(-3000);
      await slack.post(channel, `🖥 \`${room}\` pane:\n\`\`\`\n${snap}\n\`\`\``);
      return;
    }
    // Resolve the keystrokes + confirmation first (usage/unknown errors need no live session).
    let keys: string[] | null = null;
    let confirm = "";
    if (c === "stop" || c === "esc") { keys = ["Escape"]; confirm = "⏹ sent Esc — interrupting the current task"; }
    else if (c === "mode") { keys = ["BTab"]; confirm = "🔀 cycled mode (Shift+Tab)"; }
    else if (c === "keys") {
      if (!args.length) { await slack.post(channel, "usage: `!keys <key> [key …]` — e.g. `!keys 1` or `!keys Down Enter`"); return; }
      keys = args; confirm = `⌨️ sent: ${args.join(" ")}`;
    } else { await slack.post(channel, `⚠️ unknown command \`!${cmd}\` — try \`!help\``); return; }
    // Sending keys needs a live pane.
    if (!sessionExists(run, room)) { await slack.post(channel, `⚠️ no live \`${room}\` session yet — send a message to start one`); return; }
    run(["send-keys", "-t", room, ...keys]);
    await slack.post(channel, confirm);
  }

  const inbound = new Map<string, Promise<void>>();
  function handleInbound(m: InboundMsg): Promise<void> {
    if (!shouldBridge(m, cfg.allowUsers)) return Promise.resolve(); // whole event — subtype/bot_id filtering is live here
    const route = routeForChannel(cfg, m.channelName);
    if (!route) return Promise.resolve();
    // Control commands (!stop/!mode/!keys/!help) — raw keystrokes, immediate, no prompt injection.
    if (m.text.trim().startsWith("!")) return handleControl(route.room, m.channelName, m.text.trim());
    // If a tool approval is pending on this channel, a bare y/n answers it (not a new prompt).
    const pending = pendingApprovals.get(m.channelName);
    if (pending) {
      const t = m.text.trim().toLowerCase();
      if (/^(y|yes|allow|approve|ok|1)$/.test(t)) { pending("allow"); return Promise.resolve(); }
      if (/^(n|no|deny|reject|3)$/.test(t)) { pending("deny"); return Promise.resolve(); }
      // anything else → fall through and treat it as a normal new prompt
    }
    const prev = inbound.get(route.room) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(() => deliverInbound(route, m));
    const settled = next.finally(() => { if (inbound.get(route.room) === settled) inbound.delete(route.room); });
    inbound.set(route.room, settled);
    settled.catch(() => {}); // next's rejection is delivered to callers via the returned promise; settled must not surface as unhandled
    return next;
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
    promptTimeoutMs: 15_000,
    approvalTimeoutMs: 240_000, // 4 min to answer a tool-approval in Slack before it auto-denies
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
