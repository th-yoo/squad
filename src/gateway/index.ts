// src/gateway/index.ts
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { ensureServer, homeFrom } from "../serverLifecycle.ts";
import type { Run } from "../pty.ts";
import type { ChannelRoute, GatewayConfig } from "./types.ts";
import { channelForCwd, parseGatewayConfig, routeForChannel } from "./config.ts";
import { readNew } from "./tail.ts";
import { renderLine } from "./render.ts";
import { buildHookApp, type HookEvent } from "./hookServer.ts";
import { makeSquadClient, type SquadClient } from "./squadClient.ts";
import { capturePane, resolvePane, sessionExists, spawnClaudeSession, tmuxRun, waitForPrompt } from "./spawn.ts";
import { chunkText, makeBoltSlack, shouldBridge, type InboundMsg, type SlackPort } from "./slack.ts";
import { parseState, serializeState, type GatewayState } from "./state.ts";

export interface GatewayDeps {
  cfg: GatewayConfig;
  slack: SlackPort;
  squad: SquadClient;
  run: Run;
  loadStateRaw(): string | null;
  saveStateRaw(raw: string): void;
  sleep(ms: number): Promise<void>;
  pollMs: number;
  promptTimeoutMs: number;
}

export function createGateway(deps: GatewayDeps) {
  const { cfg, slack, squad, run } = deps;
  const state: GatewayState = parseState(deps.loadStateRaw());
  const save = () => deps.saveStateRaw(serializeState(state));
  let timer: ReturnType<typeof setInterval> | null = null;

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
  // response); the hook shim's curl --max-time bounds real-session wait. Errors are best-effort.
  async function onHook(e: HookEvent): Promise<void> {
    try {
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
      const tmuxUp = sessionExists(run, route.room);
      const seated = tmuxUp && (await squad.hasPaneMember(route.room));
      if (!seated) {
        // Session gone → spawn fresh (a stale-online squad row is fixed by the pane upsert).
        // Session present but unregistered (manual start, daemon restart, dead-pane remnant) →
        // ADOPT its pane. Never `kill-session` — the name may be a session the user started.
        const pane = tmuxUp ? resolvePane(run, route.room) : spawnClaudeSession(run, route.room, route.workdir);
        if (!tmuxUp && !(await waitForPrompt(run, route.room, deps.promptTimeoutMs, deps.sleep)))
          throw new Error(`claude in ${route.room} never reached its prompt`);
        await squad.joinPane(route.room, `${route.room}-agent`, pane, null);
      }
      await squad.ensureSeat(route.room);
      await squad.send(route.room, m.text);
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
  const inbound = new Map<string, Promise<void>>();
  function handleInbound(m: InboundMsg): Promise<void> {
    if (!shouldBridge(m, cfg.allowUsers)) return Promise.resolve(); // whole event — subtype/bot_id filtering is live here
    const route = routeForChannel(cfg, m.channelName);
    if (!route) return Promise.resolve();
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

  // Auto-start the squad bus like every squad CLI invocation does (serverLifecycle is client-side
  // plumbing, not server internals). Falls back to cfg.squadUrl if the bus can't come up — inbound
  // sends then surface as ⚠️ replies until it does.
  let squadUrl = cfg.squadUrl;
  try {
    squadUrl = await ensureServer(homeFrom(process.env), {
      probe: async (port) => { try { return (await fetch(`http://127.0.0.1:${port}/health`)).ok; } catch { return false; } },
      start: () => {
        const compiled = import.meta.path.startsWith("/$bunfs");
        const cmd = compiled ? [process.execPath, "serve"] : ["bun", new URL("../index.ts", import.meta.url).pathname];
        Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore", stdin: "ignore" }).unref();
      },
      waitMs: 5000, sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    });
  } catch (e) { console.error(`slack-gateway: squad bus not reachable (${String((e as Error).message)})`); }

  const slack = makeBoltSlack(bot, app);
  const gw = createGateway({
    cfg,
    slack,
    squad: makeSquadClient(squadUrl, cfg.member),
    run: tmuxRun,
    loadStateRaw: () => (existsSync(statePath) ? readFileSync(statePath, "utf8") : null),
    saveStateRaw: (raw) => writeFileSync(statePath, raw),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    pollMs: 1000,
    promptTimeoutMs: 15_000,
  });
  Bun.serve({ hostname: "127.0.0.1", port: cfg.port, fetch: gw.hookApp, idleTimeout: 0 });
  await gw.start();
  // Auto-provision configured channels (create-if-missing + self-join) now that the Slack client is
  // live. Per-channel failures are logged, not fatal — a scope gap on one channel shouldn't sink the rest.
  for (const name of Object.keys(cfg.channels)) {
    try { await slack.ensureChannel(name); }
    catch (e) { console.error(`slack-gateway: could not provision #${name}: ${String((e as Error).message)}`); }
  }
  console.log(`slack-gateway: hooks on 127.0.0.1:${cfg.port}, squad at ${squadUrl}, ${Object.keys(cfg.channels).length} channel(s)`);
}

if (import.meta.main) await gatewayMain();
