import type { AcpHandleState } from "./acp-types.ts";

export function encodeHandle(s: AcpHandleState): string {
  return Buffer.from(JSON.stringify(s), "utf8").toString("base64");
}
export function decodeHandle(runtimeSessionName: string): AcpHandleState | null {
  try {
    const o = JSON.parse(Buffer.from(runtimeSessionName, "base64").toString("utf8"));
    if (o && typeof o.pane === "string" && typeof o.transcriptPath === "string") return { pane: o.pane, transcriptPath: o.transcriptPath };
    return null;
  } catch { return null; }
}

interface Entry { pane: string; transcriptPath: string; offset: number; }
export class SessionStore {
  private m = new Map<string, Entry>();
  init(key: string, v: { pane: string; transcriptPath: string }) { this.m.set(key, { ...v, offset: 0 }); }
  get(key: string): Entry | undefined { return this.m.get(key); }
  offset(key: string): number { return this.m.get(key)?.offset ?? 0; }
  setOffset(key: string, n: number) { const e = this.m.get(key); if (e) e.offset = n; }
  drop(key: string) { this.m.delete(key); }
}

// Deterministic tmux session name for a given ACP sessionKey — shared by the runtime (spawn/target)
// and cc-commands (pane ops for !status/!keys/!mode), so neither needs to look up a handle.
export function tmuxSessionName(sessionKey: string): string {
  return "cc_" + sessionKey.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 60);
}
