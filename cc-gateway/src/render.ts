import type { RenderAction } from "./render-types.ts";

const flat = (s: string) => s.replace(/\s*\n\s*/g, " ").trim();
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…" : s);

/** Per-tool one-liner summary. Unknown tools → "" (the line is just "⚡ Name"). */
export function summarizeToolUse(name: string, input: Record<string, unknown>): string {
  const s = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : null);
  switch (name) {
    case "Bash": return s("description") ?? cut(flat(s("command") ?? ""), 80);
    case "Edit": case "Write": case "Read": case "NotebookEdit": return s("file_path") ?? "";
    case "Grep": case "Glob": return s("pattern") ?? "";
    case "Task": case "Agent": case "Skill": return s("description") ?? s("skill") ?? "";
    default: return "";
  }
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content.map((b) => (b && typeof b === "object" && (b as any).type === "text" ? String((b as any).text ?? "") : "")).join(" ");
  return "";
}

/** Transcript JSONL line → renderable actions. Unknown/meta/sidechain lines render to nothing. */
export function renderLine(line: unknown): RenderAction[] {
  if (!line || typeof line !== "object") return [];
  const l = line as any;
  if (l.isSidechain === true) return [];
  const content = l.message?.content;
  if (!Array.isArray(content)) return [];
  const out: RenderAction[] = [];
  if (l.type === "assistant") {
    for (const b of content) {
      if (b?.type === "text" && typeof b.text === "string" && b.text.trim())
        out.push({ type: "text", text: b.text });
      else if (b?.type === "tool_use" && typeof b.name === "string") {
        const sum = summarizeToolUse(b.name, b.input ?? {});
        out.push({ type: "tool", line: `⚡ ${b.name}${sum ? `: ${sum}` : ""}` });
      }
    }
  } else if (l.type === "user") {
    for (const b of content)
      if (b?.type === "tool_result" && b.is_error === true)
        out.push({ type: "tool", line: `⚠️ tool error: ${cut(flat(resultText(b.content)), 120)}` });
  }
  return out;
}
