import { test, expect } from "bun:test";
import { mapTranscriptLine } from "../src/events.ts";

const L = (o: unknown) => JSON.stringify(o);

test("assistant text block → text_delta output", () => {
  const line = JSON.parse(L({ type: "assistant", message: { content: [{ type: "text", text: "hello" }] } }));
  expect(mapTranscriptLine(line)).toEqual([{ type: "text_delta", text: "hello", stream: "output", tag: "agent_message_chunk" }]);
});

test("assistant thinking block → text_delta thought", () => {
  const line = { type: "assistant", message: { content: [{ type: "thinking", thinking: "hmm" }] } };
  expect(mapTranscriptLine(line)).toEqual([{ type: "text_delta", text: "hmm", stream: "thought", tag: "agent_thought_chunk" }]);
});

test("assistant tool_use → tool_call in_progress keyed by id, with human title", () => {
  const line = { type: "assistant", message: { content: [{ type: "tool_use", id: "tu_1", name: "Bash", input: { description: "run tests" } }] } };
  expect(mapTranscriptLine(line)).toEqual([{ type: "tool_call", toolCallId: "tu_1", title: "Bash", text: "Bash: run tests", status: "in_progress", tag: "tool_call" }]);
});

test("user tool_result → tool_call completed keyed by the same id", () => {
  const line = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_1", content: "ok" }] } };
  expect(mapTranscriptLine(line)).toEqual([{ type: "tool_call", toolCallId: "tu_1", text: "ok", status: "completed", tag: "tool_call_update" }]);
});

test("user tool_result error → status error", () => {
  const line = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_2", is_error: true, content: "boom" }] } };
  expect(mapTranscriptLine(line)).toEqual([{ type: "tool_call", toolCallId: "tu_2", text: "boom", status: "error", tag: "tool_call_update" }]);
});

test("sidechain / non-object / meta lines → no events", () => {
  expect(mapTranscriptLine({ type: "assistant", isSidechain: true, message: { content: [{ type: "text", text: "x" }] } })).toEqual([]);
  expect(mapTranscriptLine(null)).toEqual([]);
  expect(mapTranscriptLine({ type: "summary" })).toEqual([]);
});
