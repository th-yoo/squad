export interface ManagerLike {
  cancelSession(a: { sessionKey: string; reason?: string }): Promise<void>;
  setSessionRuntimeMode(a: { sessionKey: string; runtimeMode: string }): Promise<void>;
  initializeSession(a: { sessionKey: string; resumeSessionId?: string; cwd?: string }): Promise<void>;
  closeSession(a: { sessionKey: string; discardPersistentState?: boolean; reason?: string }): Promise<void>;
}
export interface PaneOps { snapshot(): string; keys(ks: string[]): void; }
export interface SessionInfo { id: string; mtime: number; hint: string; }
export interface RoomInfo { id: string; cwd: string; current?: boolean; }
export interface StatusInfo {
  cwd: string; branch: string;                    // branch "" when not a git repo
  sessionId: string; name: string; status: string;
  model: string;                                  // "" until the session's first reply
  paneMode: string;                               // Shift+Tab permission mode; "" when unreadable
  tmuxSession: string;                            // live pane's tmux session name
  contextTokens: number | null;                   // null until the session's first reply
  contextWindow: number;
  auto: boolean;
}
export interface CmdCtx {
  sessionKey: string; manager: ManagerLike; pane: PaneOps;
  listSessions?: () => SessionInfo[];
  rooms?: () => RoomInfo[];                       // configured agents.list projects
  resolvePath?: (p: string) => string | null;     // expand ~, mkdir -p, return abs path (null = invalid)
  sessionInfo?: () => StatusInfo | null | Promise<StatusInfo | null>; // live pane claude introspection
}
export interface CmdOutcome { reply: string; }

const HELP = ["*acp-tmux commands*", "`!help` — this list", "`!auto on|off` — tool auto-approve (ACP mode)",
  "`!stop` — interrupt the current turn", "`!new [path]` — fresh session (optionally in a new/other directory)",
  "`!resume [id]` — list sessions / resume one", "`!use [room]` — list configured rooms / switch to one",
  "`!status` — repo · session · context usage · auto-approve", "`!screen` — raw pane snapshot",
  "`!keys <k>…` — raw tmux keys", "`!mode` — cycle permission mode (Shift+Tab)"].join("\n");

export function parseCommand(text: string): { cmd: string; args: string[] } | null {
  const t = text.trim();
  if (!t.startsWith("!")) return null;
  const [cmd, ...args] = t.slice(1).trim().split(/\s+/);
  return { cmd: (cmd ?? "").toLowerCase(), args };
}

export async function routeCommand(p: { cmd: string; args: string[] }, c: CmdCtx): Promise<CmdOutcome> {
  const { sessionKey, manager, pane } = c;
  switch (p.cmd) {
    case "help": case "": return { reply: HELP };
    case "stop": case "esc": await manager.cancelSession({ sessionKey, reason: "user" }); return { reply: "⏹ interrupted" };
    case "auto": {
      const on = /^(on|yes|1|true)$/i.test(p.args[0] ?? "on");
      await manager.setSessionRuntimeMode({ sessionKey, runtimeMode: on ? "auto" : "normal" });
      return { reply: on ? "✅ auto-approve ON" : "🔐 auto-approve OFF" };
    }
    case "new": {
      let cwd: string | undefined;
      if (p.args[0]) {
        const dir = c.resolvePath?.(p.args[0]);
        if (!dir) return { reply: `⚠️ cannot use path \`${p.args[0]}\` — absolute or \`~/\` path required` };
        cwd = dir;
      }
      await manager.closeSession({ sessionKey, discardPersistentState: true, reason: "new" });
      await manager.initializeSession({ sessionKey, ...(cwd ? { cwd } : {}) });
      return { reply: cwd ? `🆕 fresh session in \`${cwd}\`` : "🆕 fresh session" };
    }
    case "use": {
      const rooms = c.rooms?.() ?? [];
      if (!p.args[0]) {
        if (!rooms.length) return { reply: "no rooms configured — add agents.list entries in openclaw.json" };
        return { reply: ["*rooms* — `!use <room>`", ...rooms.map((r) => `${r.current ? "▶ " : ""}\`${r.id}\` · ${r.cwd}`)].join("\n") };
      }
      const room = rooms.find((r) => r.id === p.args[0]!.toLowerCase());
      if (!room) return { reply: `⚠️ unknown room \`${p.args[0]}\` — \`!use\` lists rooms` };
      await manager.closeSession({ sessionKey, discardPersistentState: true, reason: "use" });
      await manager.initializeSession({ sessionKey, cwd: room.cwd });
      return { reply: `🚪 switched to \`${room.id}\` · ${room.cwd}` };
    }
    case "resume": {
      if (!p.args[0]) {
        const ss = c.listSessions?.() ?? [];
        if (!ss.length) return { reply: "no sessions found — usage: `!resume <sessionId>`" };
        // en-CA renders "2026-07-19, 16:21:33" — keep through minutes (17 chars).
        const fmt = (ms: number) => new Date(ms).toLocaleString("en-CA", { timeZone: "Asia/Seoul", hour12: false }).slice(0, 17);
        return { reply: ["*sessions* (newest first) — `!resume <id>`", ...ss.map((s) => `\`${s.id}\` · ${fmt(s.mtime)}${s.hint ? ` · ${s.hint}` : ""}`)].join("\n") };
      }
      // Close first: ensureSession only spawns when no pane exists, so resumeSessionId is
      // silently ignored unless the live pane is recycled.
      await manager.closeSession({ sessionKey, discardPersistentState: true, reason: "resume" });
      await manager.initializeSession({ sessionKey, resumeSessionId: p.args[0] });
      return { reply: `▶️ resumed ${p.args[0]}` };
    }
    case "status": {
      const s = await c.sessionInfo?.();
      if (!s) return { reply: "no live session info — is the pane running? (`!screen` shows the raw pane)" };
      const kt = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
      const context = s.contextTokens === null
        ? "context: (no reply yet)"
        : `context: ${kt(s.contextTokens)}/${kt(s.contextWindow)} tokens (${Math.round((s.contextTokens / s.contextWindow) * 100)}%)`;
      return { reply: [
        "📊 *status*",
        `repo: \`${s.cwd}\`${s.branch ? ` (${s.branch})` : ""}`,
        `session: \`${s.sessionId}\`${s.name ? ` · ${s.name}` : ""}${s.status ? ` · ${s.status}` : ""}`,
        ...(s.model ? [`model: \`${s.model}\``] : []),
        context,
        ...(s.paneMode ? [`mode: ${s.paneMode} (\`!mode\` cycles)`] : []),
        `auto-approve: ${s.auto ? "ON" : "OFF"}`,
        ...(s.tmuxSession ? [`tmux: \`tmux attach -t ${s.tmuxSession}\``] : []),
      ].join("\n") };
    }
    case "screen": return { reply: "🖥 pane:\n```\n" + pane.snapshot() + "\n```" };
    case "keys": if (!p.args.length) return { reply: "usage: `!keys <key> …`" }; pane.keys(p.args); return { reply: `⌨️ sent: ${p.args.join(" ")}` };
    case "mode": pane.keys(["BTab"]); return { reply: "🔀 mode toggled (Shift+Tab)" };
    default: return { reply: `⚠️ unknown command \`!${p.cmd}\` — try \`!help\`` };
  }
}
