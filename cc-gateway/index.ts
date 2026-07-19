// Merged single-plugin entry: registers the acp-tmux backend (service) AND the !-command hook.
import { registerAcpRuntimeBackend, unregisterAcpRuntimeBackend, tryDispatchAcpReplyHook } from "openclaw/plugin-sdk/acp-runtime-backend";
import { getAcpSessionManager } from "openclaw/plugin-sdk/acp-runtime";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { readdirSync, statSync, openSync, readSync, closeSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { tmuxRun, capturePane, paneMode } from "./src/spawn.ts";
import { encodeWorkdir } from "./src/sessions.ts";
import { tmuxSessionName } from "./src/session-state.ts";
import { readMode } from "./src/policy.ts";
import { buildRuntime } from "./src/runtime.ts";
import { parseCommand, routeCommand } from "./src/commands.ts";

const BACKEND_ID = "acp-tmux";

// Resolve the newest transcript for a spawned session's cwd (Claude Code writes
// ~/.claude/projects/<enc>/<uuid>.jsonl). Returns a "…/pending.jsonl" sentinel until one exists.
// Current context size ≈ the LAST assistant message's usage: everything the model read plus what
// it wrote. Also carries that message's model id. Tail-read only — transcripts grow to megabytes.
const lastAssistantMeta = (path: string): { tokens: number | null; model: string } => {
  const out: { tokens: number | null; model: string } = { tokens: null, model: "" };
  try {
    const size = statSync(path).size;
    const fd = openSync(path, "r"); const buf = Buffer.alloc(Math.min(size, 262144));
    const n = readSync(fd, buf, 0, buf.length, Math.max(0, size - buf.length)); closeSync(fd);
    for (const line of buf.toString("utf8", 0, n).split("\n")) {
      try {
        const o = JSON.parse(line);
        if (o?.type !== "assistant") continue;
        const u = o.message?.usage;
        if (u) out.tokens = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0);
        if (typeof o.message?.model === "string") out.model = o.message.model;
      } catch {}
    }
  } catch {}
  return out;
};

// Authoritative context window from the Models API (max_input_tokens), authenticated with
// Claude Code's own OAuth token from the macOS keychain. Model windows are immutable per
// model id, so results persist to disk — the API is only called for a model never seen
// before (memory → model-windows.json → API). null on any failure → static fallback below.
const windowCache = new Map<string, number>();
const windowsFile = (home: string) =>
  `${process.env.OPENCLAW_STATE_DIR ?? `${home}/.openclaw-ccacp`}/acp-tmux/model-windows.json`;
const apiMaxInputTokens = async (model: string, home: string): Promise<number | null> => {
  if (windowCache.has(model)) return windowCache.get(model)!;
  let saved: Record<string, number> = {};
  try { saved = JSON.parse(readFileSync(windowsFile(home), "utf8")); } catch {}
  if (typeof saved[model] === "number") { windowCache.set(model, saved[model]); return saved[model]; }
  try {
    const raw = spawnSync("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], { encoding: "utf8" }).stdout;
    const tok = JSON.parse(raw)?.claudeAiOauth?.accessToken;
    if (typeof tok !== "string") return null;
    const r = await fetch(`https://api.anthropic.com/v1/models/${model}`, {
      headers: { Authorization: `Bearer ${tok}`, "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20" },
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) return null;
    const j: any = await r.json();
    if (typeof j?.max_input_tokens !== "number") return null;
    windowCache.set(model, j.max_input_tokens);
    try {
      mkdirSync(dirname(windowsFile(home)), { recursive: true });
      writeFileSync(windowsFile(home), JSON.stringify({ ...saved, [model]: j.max_input_tokens }, null, 2) + "\n");
    } catch {}
    return j.max_input_tokens;
  } catch { return null; }
};

// Effective window for the CC session: Fable 5 / Mythos 5 run at the API max by default; other
// models run 200k in Claude Code unless the settings model carries the "[1m]" opt-in suffix.
const contextWindowFor = async (model: string, home: string): Promise<number> => {
  const apiMax = await apiMaxInputTokens(model, home);
  let oneM = model.startsWith("claude-fable-5") || model.startsWith("claude-mythos-5");
  if (!oneM) {
    try {
      const s = JSON.parse(readFileSync(`${home}/.claude/settings.json`, "utf8"));
      oneM = typeof s.model === "string" && s.model.includes("[1m]") && s.model.startsWith(model);
    } catch {}
  }
  if (oneM) return apiMax ?? 1_000_000;
  return Math.min(apiMax ?? 200_000, 200_000);
};

const gitBranch = (cwd: string): string => {
  try {
    const head = readFileSync(`${cwd}/.git/HEAD`, "utf8").trim();
    return head.startsWith("ref: refs/heads/") ? head.slice("ref: refs/heads/".length) : head.slice(0, 8);
  } catch { return ""; }
};

// One-line hint for a transcript: its summary line if present, else the first user message.
// Reads only the head of the file — transcripts grow to megabytes.
const sessionHint = (path: string): string => {
  try {
    const fd = openSync(path, "r"); const buf = Buffer.alloc(32768);
    const n = readSync(fd, buf, 0, buf.length, 0); closeSync(fd);
    for (const line of buf.toString("utf8", 0, n).split("\n")) {
      try {
        const o = JSON.parse(line);
        if (o.type === "summary" && typeof o.summary === "string") return o.summary.replace(/\s+/g, " ").slice(0, 60);
        if (o.type === "user") {
          const cnt = o.message?.content;
          const t = typeof cnt === "string" ? cnt : Array.isArray(cnt) ? (cnt.find((b: any) => b.type === "text")?.text ?? "") : "";
          if (t) return t.replace(/\s+/g, " ").slice(0, 60);
        }
      } catch {}
    }
  } catch {}
  return "";
};

const findTranscript = (home: string) => (workdir: string): string => {
  const dir = `${home}/.claude/projects/${encodeWorkdir(workdir)}`;
  try {
    const f = readdirSync(dir).filter((n) => n.endsWith(".jsonl"))
      .map((n) => ({ n, m: statSync(`${dir}/${n}`).mtimeMs })).sort((a, b) => b.m - a.m)[0];
    return f ? `${dir}/${f.n}` : `${dir}/pending.jsonl`;
  } catch { return `${dir}/pending.jsonl`; }
};

export default {
  id: "cc-gateway", name: "CC Gateway",
  register(api: any) {
    const home = process.env.HOME ?? homedir();
    const cfg = api.config; // OpenClawConfig — the REQUIRED first arg of every AcpSessionManager method
                            // (the manager does NOT store/expose cfg; `manager.cfg` does not exist).
    api.registerService({
      id: "cc-gateway-runtime",
      async start(ctx: any) {
        const stateDir = ctx?.stateDir ?? process.env.OPENCLAW_STATE_DIR ?? `${home}/.openclaw-ccacp`;
        const runtime = buildRuntime({
          run: tmuxRun, home, stateDir,
          sleep: (ms) => new Promise((r) => setTimeout(r, ms)), promptTimeoutMs: 90_000,
          findTranscript: findTranscript(home),
        });
        void getAcpSessionManager();
        registerAcpRuntimeBackend({ id: BACKEND_ID, runtime });
        ctx?.logger?.info?.("cc-gateway backend live");
      },
      async stop() { unregisterAcpRuntimeBackend(BACKEND_ID); },
    });
    // Claim turns for ACP-bound sessions; without this openclaw falls back to the
    // embedded agent (which needs a provider API key) and our backend never runs.
    api.on("reply_dispatch", (event: any, ctx: any) => tryDispatchAcpReplyHook(event, ctx));
    // before_dispatch (not inbound_claim): inbound_claim only fires for plugin-owned
    // conversation bindings; config bindings[] routes reach before_dispatch → reply_dispatch.
    api.on("before_dispatch", async (event: any) => {
      const parsed = parseCommand(String(event.content ?? "")); if (!parsed) return;
      const sessionKey: string | undefined = event.sessionKey; // OPTIONAL on the event
      if (!sessionKey) return { handled: true, text: "no active session here yet — send a message first" };
      const manager: any = getAcpSessionManager(); const sess = tmuxSessionName(sessionKey);
      // sessionKey is agent:<id>:… — re-inits (!new/!resume) must re-supply the agent's configured
      // cwd or the manager spawns the fresh claude in $HOME (untrusted dir, wrong transcripts).
      const agentId = sessionKey.split(":")[1] ?? "";
      const agentCwd = cfg?.agents?.list?.find((a: any) => a?.id === agentId)?.runtime?.acp?.cwd;
      // The session's LIVE cwd (post !use/!new <path>) — manager meta wins over the config default.
      let liveCwd: string | undefined;
      try { const r = manager.resolveSession({ cfg, sessionKey }); if (r?.kind === "ready") liveCwd = r.meta?.cwd ?? undefined; } catch {}
      const effCwd = liveCwd ?? agentCwd;
      const m = {
        cancelSession: (a: any) => manager.cancelSession({ cfg, ...a }),
        setSessionRuntimeMode: (a: any) => manager.setSessionRuntimeMode({ cfg, ...a }),
        initializeSession: (a: any) => manager.initializeSession({ cfg, agent: "claude", mode: "persistent", ...(agentCwd ? { cwd: agentCwd } : {}), ...a }),
        closeSession: async (a: any) => {
          await manager.closeSession({ cfg, allowBackendUnavailable: true, ...a });
          // The manager fast-resets sessions without a stable ACP session id and never calls
          // backend.close — kill the pane ourselves or !new leaves the old claude running.
          if (a.discardPersistentState) tmuxRun(["kill-session", "-t", `=${sess}`]);
        },
      };
      const pane = {
        snapshot: () => capturePane(tmuxRun, sess).split("\n").slice(-30).join("\n").slice(-3000),
        keys: (ks: string[]) => { tmuxRun(["send-keys", "-t", sess, ...ks]); },
      };
      const listSessions = () => {
        const dir = `${home}/.claude/projects/${encodeWorkdir(effCwd ?? home)}`;
        try {
          return readdirSync(dir).filter((n) => n.endsWith(".jsonl"))
            .map((n) => ({ id: n.slice(0, -6), mtime: statSync(`${dir}/${n}`).mtimeMs, hint: sessionHint(`${dir}/${n}`) }))
            .sort((a, b) => b.mtime - a.mtime).slice(0, 5);
        } catch { return []; }
      };
      const rooms = () => (cfg?.agents?.list ?? [])
        .map((a: any) => ({ id: String(a?.id ?? ""), cwd: String(a?.runtime?.acp?.cwd ?? "") }))
        .filter((r: any) => r.id && r.cwd)
        .map((r: any) => ({ ...r, current: r.cwd === effCwd }));
      const resolvePath = (p: string): string | null => {
        const abs = p.replace(/^~(?=\/|$)/, home);
        if (!abs.startsWith("/")) return null;
        try { mkdirSync(abs, { recursive: true }); return abs; } catch { return null; }
      };
      const sessionInfo = async () => {
        const r = tmuxRun(["display-message", "-p", "-t", sess, "#{pane_pid}"]);
        const pid = r.exitCode === 0 ? r.stdout.trim() : "";
        if (!/^\d+$/.test(pid)) return null;
        try {
          const j = JSON.parse(readFileSync(`${home}/.claude/sessions/${pid}.json`, "utf8"));
          if (typeof j.sessionId !== "string" || typeof j.cwd !== "string") return null;
          const stateDir = process.env.OPENCLAW_STATE_DIR ?? `${home}/.openclaw-ccacp`;
          const meta = lastAssistantMeta(`${home}/.claude/projects/${encodeWorkdir(j.cwd)}/${j.sessionId}.jsonl`);
          return {
            cwd: j.cwd, branch: gitBranch(j.cwd),
            sessionId: j.sessionId, name: String(j.name ?? ""), status: String(j.status ?? ""),
            model: meta.model,
            paneMode: paneMode(capturePane(tmuxRun, sess)),
            tmuxSession: sess,
            contextTokens: meta.tokens,
            contextWindow: await contextWindowFor(meta.model, home),
            auto: readMode(stateDir, sessionKey) === "auto",
          };
        } catch { return null; }
      };
      const outcome = await routeCommand(parsed, { sessionKey, manager: m, pane, listSessions, rooms, resolvePath, sessionInfo });
      return { handled: true, text: outcome.reply };
    });
  },
};
