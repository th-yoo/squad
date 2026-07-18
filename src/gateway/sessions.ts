import { readdirSync, readFileSync, statSync } from "node:fs";

export interface SessionInfo { id: string; label: string; }

/** CC stores a project's transcripts under ~/.claude/projects/<workdir with '/'→'-'>/<uuid>.jsonl. */
export function encodeWorkdir(workdir: string): string {
  return workdir.replace(/\//g, "-");
}

/** The first real user prompt in a transcript — used as a human label. Skips tool-result user turns,
 *  empty lines, and legacy squad-framed injections. */
export function firstPromptOf(transcript: string): string {
  for (const line of transcript.split("\n")) {
    if (!line.trim()) continue;
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    if (o?.type !== "user") continue;
    const c = o.message?.content;
    const s = typeof c === "string"
      ? c
      : Array.isArray(c) ? c.map((b) => (b?.type === "text" ? String(b.text ?? "") : "")).join(" ") : "";
    const t = s.replace(/\s+/g, " ").trim();
    if (t && !t.startsWith("[squad")) return t;
  }
  return "(no prompt)";
}

/** Every real user prompt in a transcript, in order — skips tool-results, empties, legacy squad
 *  framing, and `!` control commands (which aren't prompts). */
export function promptsOf(transcript: string): string[] {
  const out: string[] = [];
  for (const line of transcript.split("\n")) {
    if (!line.trim()) continue;
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    if (o?.type !== "user") continue;
    const c = o.message?.content;
    const s = typeof c === "string"
      ? c
      : Array.isArray(c) ? c.map((b) => (b?.type === "text" ? String(b.text ?? "") : "")).join(" ") : "";
    const t = s.replace(/\s+/g, " ").trim();
    if (t && !t.startsWith("[squad") && !t.startsWith("!")) out.push(t);
  }
  return out;
}

/** User prompts of one session, read from its transcript file. */
export function sessionPromptsFs(home: string, workdir: string, sessionId: string): string[] {
  const path = `${home}/.claude/projects/${encodeWorkdir(workdir)}/${sessionId}.jsonl`;
  try { return promptsOf(readFileSync(path, "utf8")); } catch { return []; }
}

const hhmm = (ms: number): string => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

/**
 * sessionId → session name, read from the per-process metadata CC writes to
 * ~/.claude/sessions/<pid>.json. `name` is what `/rename` sets (a `nameSource:"derived"` means CC
 * auto-generated it; an absent nameSource means the user set it). Keyed by sessionId — on collisions
 * (a session resumed under a new pid, or a reused pid) the most-recently-updated file wins.
 * Best-effort: a long-dead session whose pid file was recycled simply won't be found.
 */
export function sessionNamesFs(home: string): Map<string, string> {
  const dir = `${home}/.claude/sessions`;
  const best = new Map<string, { name: string; updatedAt: number }>();
  let files: string[];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { return new Map(); }
  for (const f of files) {
    let o: any;
    try { o = JSON.parse(readFileSync(`${dir}/${f}`, "utf8")); } catch { continue; }
    if (typeof o?.sessionId !== "string" || typeof o?.name !== "string" || !o.name) continue;
    const upd = typeof o.updatedAt === "number" ? o.updatedAt : 0;
    const prev = best.get(o.sessionId);
    if (!prev || upd >= prev.updatedAt) best.set(o.sessionId, { name: o.name, updatedAt: upd });
  }
  const out = new Map<string, string>();
  for (const [id, v] of best) out.set(id, v.name);
  return out;
}

/**
 * Most-recent-first list of a project's past sessions. Label leads with the session NAME (what
 * `/rename` sets, via ~/.claude/sessions) when one is known, else falls back to the first user prompt:
 * "MM-DD HH:MM · <name-or-first-prompt>".
 */
export function listSessionsFs(home: string, workdir: string, limit = 8): SessionInfo[] {
  const dir = `${home}/.claude/projects/${encodeWorkdir(workdir)}`;
  let files: string[];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")); } catch { return []; }
  const rows = files.map((f) => {
    const path = `${dir}/${f}`;
    let mtime = 0;
    try { mtime = statSync(path).mtimeMs; } catch { /* skip */ }
    return { id: f.replace(/\.jsonl$/, ""), path, mtime };
  }).sort((a, b) => b.mtime - a.mtime).slice(0, limit);
  const names = sessionNamesFs(home);
  return rows.map(({ id, path, mtime }) => {
    const name = names.get(id);
    if (name) return { id, label: `${hhmm(mtime)} · ${name.slice(0, 60)}` };
    let prompt = "(no prompt)";
    try { prompt = firstPromptOf(readFileSync(path, "utf8")); } catch { /* unreadable */ }
    return { id, label: `${hhmm(mtime)} · ${prompt.slice(0, 60)}` };
  });
}
