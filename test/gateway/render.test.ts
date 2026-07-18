import { test, expect } from "bun:test";
import { renderLine, summarizeToolUse } from "../../src/gateway/render.ts";

const asst = (content: unknown[]) => ({ type: "assistant", message: { role: "assistant", content } });

test("assistant text block → text action; thinking omitted", () => {
  const a = renderLine(asst([{ type: "thinking", thinking: "hmm" }, { type: "text", text: "done: 3 tests pass" }]));
  expect(a).toEqual([{ type: "text", text: "done: 3 tests pass" }]);
});

test("tool_use → ⚡ one-liner with per-tool summary", () => {
  const a = renderLine(asst([{ type: "tool_use", name: "Bash", input: { command: "bun test", description: "Run tests" } }]));
  expect(a).toEqual([{ type: "tool", line: "⚡ Bash: Run tests" }]);
});

test("summarizeToolUse rules", () => {
  expect(summarizeToolUse("Bash", { command: "bun test" })).toBe("bun test");
  expect(summarizeToolUse("Bash", { command: "x".repeat(200) })).toBe("x".repeat(80) + "…");
  expect(summarizeToolUse("Edit", { file_path: "/a/b.ts" })).toBe("/a/b.ts");
  expect(summarizeToolUse("Write", { file_path: "/a/b.ts" })).toBe("/a/b.ts");
  expect(summarizeToolUse("Read", { file_path: "/a/b.ts" })).toBe("/a/b.ts");
  expect(summarizeToolUse("Grep", { pattern: "foo.*bar" })).toBe("foo.*bar");
  expect(summarizeToolUse("Task", { description: "explore repo" })).toBe("explore repo");
  expect(summarizeToolUse("Mystery", { x: 1 })).toBe("");
});

test("tool_result with is_error → ⚠️ line (string and block-array contents)", () => {
  const u1 = { type: "user", message: { role: "user", content: [{ type: "tool_result", is_error: true, content: "boom\nline2" }] } };
  expect(renderLine(u1)).toEqual([{ type: "tool", line: "⚠️ tool error: boom line2" }]);
  const u2 = { type: "user", message: { role: "user", content: [{ type: "tool_result", is_error: true, content: [{ type: "text", text: "bad" }] }] } };
  expect(renderLine(u2)).toEqual([{ type: "tool", line: "⚠️ tool error: bad" }]);
});

test("successful tool_result, plain user prompts, meta lines, sidechains → nothing", () => {
  expect(renderLine({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } })).toEqual([]);
  expect(renderLine({ type: "user", message: { role: "user", content: "hello" } })).toEqual([]);
  expect(renderLine({ type: "system", subtype: "info" })).toEqual([]);
  expect(renderLine({ type: "summary", summary: "…" })).toEqual([]);
  expect(renderLine({ isSidechain: true, type: "assistant", message: { content: [{ type: "text", text: "x" }] } })).toEqual([]);
  expect(renderLine("garbage")).toEqual([]);
  expect(renderLine(null)).toEqual([]);
});
