// test/gateway/spawn.test.ts
import { test, expect } from "bun:test";
import type { Run } from "../../src/pty.ts";
import { sessionExists, spawnClaudeSession, capturePane, waitForPrompt } from "../../src/gateway/spawn.ts";

/** Scripted fake tmux: maps the subcommand (args[0]) to a canned result; records calls. */
function fakeRun(script: Record<string, { stdout: string; exitCode: number }>): { run: Run; calls: string[][] } {
  const calls: string[][] = [];
  const run: Run = (args) => { calls.push(args); return script[args[0]!] ?? { stdout: "", exitCode: 1 }; };
  return { run, calls };
}

test("sessionExists maps has-session exit code", () => {
  expect(sessionExists(fakeRun({ "has-session": { stdout: "", exitCode: 0 } }).run, "r")).toBe(true);
  expect(sessionExists(fakeRun({}).run, "r")).toBe(false);
});

test("spawnClaudeSession creates detached session in workdir and returns the pane id", () => {
  const { run, calls } = fakeRun({
    "new-session": { stdout: "", exitCode: 0 },
    "list-panes": { stdout: "%7\n", exitCode: 0 },
  });
  expect(spawnClaudeSession(run, "meta-harness", "/w", "claude")).toBe("%7");
  expect(calls[0]).toEqual(["new-session", "-d", "-s", "meta-harness", "-c", "/w", "claude"]);
  expect(calls[1]).toEqual(["list-panes", "-t", "=meta-harness", "-F", "#{pane_id}"]);
});

test("spawnClaudeSession throws when tmux fails or pane can't be resolved", () => {
  expect(() => spawnClaudeSession(fakeRun({}).run, "r", "/w")).toThrow(/new-session failed/);
  const noPane = fakeRun({ "new-session": { stdout: "", exitCode: 0 }, "list-panes": { stdout: "", exitCode: 0 } });
  expect(() => spawnClaudeSession(noPane.run, "r", "/w")).toThrow(/pane/);
});

test("waitForPrompt polls capture-pane until ❯ appears; times out to false", async () => {
  let n = 0;
  const run: Run = (args) => args[0] === "capture-pane"
    ? { stdout: ++n >= 3 ? "welcome\n❯ \n" : "starting…\n", exitCode: 0 }
    : { stdout: "", exitCode: 1 };
  expect(await waitForPrompt(run, "r", 1000, async () => {})).toBe(true);
  expect(n).toBe(3);
  const never: Run = () => ({ stdout: "starting…", exitCode: 0 });
  let clock = 0;
  expect(await waitForPrompt(never, "r", 100, async () => { clock += 60; }, () => clock)).toBe(false);
});

test("capturePane returns pane text, empty on error", () => {
  expect(capturePane(fakeRun({ "capture-pane": { stdout: "hi\n❯", exitCode: 0 } }).run, "r")).toBe("hi\n❯");
  expect(capturePane(fakeRun({}).run, "r")).toBe("");
});
