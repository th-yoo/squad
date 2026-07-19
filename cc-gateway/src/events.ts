import { summarizeToolUse } from "./render.ts";
import type { AcpEvent } from "./acp-types.ts";

const flat = (s: string) => s.replace(/\s*\n\s*/g, " ").trim();
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…" : s);
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content.map((b) => (b && typeof b === "object" && (b as any).type === "text" ? String((b as any).text ?? "") : "")).join(" ");
  return "";
}

/** Claude Code transcript JSONL line → ACP events. Unknown/meta/sidechain → []. */
export function mapTranscriptLine(line: unknown): AcpEvent[] {
  if (!line || typeof line !== "object") return [];
  const l = line as any;
  if (l.isSidechain === true) return [];
  const content = l.message?.content;
  if (!Array.isArray(content)) return [];
  const out: AcpEvent[] = [];
  if (l.type === "assistant") {
    for (const b of content) {
      if (b?.type === "text" && typeof b.text === "string" && b.text.trim())
        out.push({ type: "text_delta", text: b.text, stream: "output", tag: "agent_message_chunk" });
      else if (b?.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim())
        out.push({ type: "text_delta", text: b.thinking, stream: "thought", tag: "agent_thought_chunk" });
      else if (b?.type === "tool_use" && typeof b.name === "string") {
        const sum = summarizeToolUse(b.name, b.input ?? {});
        out.push({ type: "tool_call", toolCallId: b.id, title: b.name, text: `${b.name}${sum ? `: ${sum}` : ""}`, status: "in_progress", tag: "tool_call" });
      }
    }
  } else if (l.type === "user") {
    for (const b of content) {
      if (b?.type === "tool_result")
        out.push({ type: "tool_call", toolCallId: b.tool_use_id, text: cut(flat(resultText(b.content)), 200), status: b.is_error === true ? "error" : "completed", tag: "tool_call_update" });
    }
  }
  return out;
}
