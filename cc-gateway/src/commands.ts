export interface ManagerLike {
  cancelSession(a: { sessionKey: string; reason?: string }): Promise<void>;
  setSessionRuntimeMode(a: { sessionKey: string; runtimeMode: string }): Promise<void>;
  initializeSession(a: { sessionKey: string; resumeSessionId?: string }): Promise<void>;
  closeSession(a: { sessionKey: string; discardPersistentState?: boolean; reason?: string }): Promise<void>;
}
export interface PaneOps { snapshot(): string; keys(ks: string[]): void; }
export interface CmdCtx { sessionKey: string; manager: ManagerLike; pane: PaneOps; }
export interface CmdOutcome { reply: string; }

const HELP = ["*acp-tmux commands*", "`!help` — this list", "`!auto on|off` — tool auto-approve (ACP mode)",
  "`!stop` — interrupt the current turn", "`!new` — start a fresh session", "`!resume <id>` — resume a session",
  "`!status` — pane snapshot", "`!keys <k>…` — raw tmux keys", "`!mode` — cycle permission mode (Shift+Tab)"].join("\n");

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
    case "new": await manager.closeSession({ sessionKey, discardPersistentState: true, reason: "new" }); await manager.initializeSession({ sessionKey }); return { reply: "🆕 fresh session" };
    case "resume": {
      if (!p.args[0]) return { reply: "usage: `!resume <sessionId>`" };
      // Close first: ensureSession only spawns when no pane exists, so resumeSessionId is
      // silently ignored unless the live pane is recycled.
      await manager.closeSession({ sessionKey, discardPersistentState: true, reason: "resume" });
      await manager.initializeSession({ sessionKey, resumeSessionId: p.args[0] });
      return { reply: `▶️ resumed ${p.args[0]}` };
    }
    case "status": return { reply: "🖥 pane:\n```\n" + pane.snapshot() + "\n```" };
    case "keys": if (!p.args.length) return { reply: "usage: `!keys <key> …`" }; pane.keys(p.args); return { reply: `⌨️ sent: ${p.args.join(" ")}` };
    case "mode": pane.keys(["BTab"]); return { reply: "🔀 mode toggled (Shift+Tab)" };
    default: return { reply: `⚠️ unknown command \`!${p.cmd}\` — try \`!help\`` };
  }
}
