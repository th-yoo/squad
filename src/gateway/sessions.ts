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

/** Most-recent-first list of a project's past sessions (id + "MM-DD HH:MM · first prompt"). */
export function listSessionsFs(home: string, workdir: string, limit = 8): SessionInfo[] {
  const dir = `${home}/.claude/projects/${encodeWorkdir(workdir)}`;
  let names: string[];
  try { names = readdirSync(dir).filter((f) => f.endsWith(".jsonl")); } catch { return []; }
  const rows = names.map((f) => {
    const path = `${dir}/${f}`;
    let mtime = 0;
    try { mtime = statSync(path).mtimeMs; } catch { /* skip */ }
    return { id: f.replace(/\.jsonl$/, ""), path, mtime };
  }).sort((a, b) => b.mtime - a.mtime).slice(0, limit);
  return rows.map(({ id, path, mtime }) => {
    let prompt = "(no prompt)";
    try { prompt = firstPromptOf(readFileSync(path, "utf8")); } catch { /* unreadable */ }
    return { id, label: `${hhmm(mtime)} · ${prompt.slice(0, 60)}` };
  });
}
