import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeWorkdir, firstPromptOf, listSessionsFs, promptsOf } from "../../src/gateway/sessions.ts";

test("encodeWorkdir turns a path into CC's project-dir name", () => {
  expect(encodeWorkdir("/Users/yoo/z2/squad")).toBe("-Users-yoo-z2-squad");
});

test("firstPromptOf returns the first real user prompt, skipping tool-results, empties, and squad framing", () => {
  const t = [
    '{"type":"assistant","message":{"content":[{"type":"text","text":"hi"}]}}',
    '{"type":"user","message":{"content":[{"type":"tool_result","content":"ok"}]}}', // no text → skip
    '{"type":"user","message":{"content":"[squad #x] a: legacy"}}',                   // legacy framing → skip
    '{"type":"user","message":{"content":[{"type":"text","text":"  what   files? "}]}}',
  ].join("\n");
  expect(firstPromptOf(t)).toBe("what files?");
  expect(firstPromptOf('{"type":"assistant","message":{"content":[]}}')).toBe("(no prompt)");
});

test("promptsOf returns all user prompts in order, skipping tool-results, framing, and !commands", () => {
  const t = [
    '{"type":"user","message":{"content":[{"type":"text","text":"first"}]}}',
    '{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}',
    '{"type":"user","message":{"content":[{"type":"tool_result","content":"x"}]}}',   // skip
    '{"type":"user","message":{"content":"!auto on"}}',                                 // skip control cmd
    '{"type":"user","message":{"content":[{"type":"text","text":"second"}]}}',
  ].join("\n");
  expect(promptsOf(t)).toEqual(["first", "second"]);
});

test("listSessionsFs lists a project's transcripts most-recent-first with a labelled first prompt", () => {
  const home = mkdtempSync(join(tmpdir(), "gw-sess-"));
  const dir = join(home, ".claude", "projects", encodeWorkdir("/w/proj"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "old.jsonl"), '{"type":"user","message":{"content":[{"type":"text","text":"first task"}]}}\n');
  // ensure a later mtime for the second file
  const now = Date.now();
  writeFileSync(join(dir, "new.jsonl"), '{"type":"user","message":{"content":[{"type":"text","text":"second task"}]}}\n');
  const { utimesSync } = require("node:fs");
  utimesSync(join(dir, "old.jsonl"), new Date(now - 60000), new Date(now - 60000));
  utimesSync(join(dir, "new.jsonl"), new Date(now), new Date(now));
  const out = listSessionsFs(home, "/w/proj");
  expect(out.map((s) => s.id)).toEqual(["new", "old"]);         // most-recent-first
  expect(out[0]!.label).toContain("second task");
  expect(listSessionsFs(home, "/nonexistent")).toEqual([]);     // no dir → empty
});
