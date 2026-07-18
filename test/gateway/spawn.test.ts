// test/gateway/spawn.test.ts
import { test, expect } from "bun:test";
import type { Run } from "../../src/pty.ts";
import { sessionExists, spawnClaudeSession, capturePane, waitForPrompt, injectPrompt, isBusy, isIdlePrompt } from "../../src/gateway/spawn.ts";

/** Scripted fake tmux: maps the subcommand (args[0]) to a canned result; records calls. */
function fakeRun(script: Record<string, { stdout: string; exitCode: number }>): { run: Run; calls: string[][] } {
  const calls: string[][] = [];
  const run: Run = (args) => { calls.push(args); return script[args[0]!] ?? { stdout: "", exitCode: 1 }; };
  return { run, calls };
}

// Regression: claude's ANSWER prose can contain a busy phrase (here it literally explained the
// gateway's "esc to interrupt" heuristic). That must NOT be read as "still generating" — the busy
// state lives only in the live footer just above/below the input box, not in the transcript.
const IDLE_PANE_WITH_BUSY_PROSE = [
  "  We detect generation with heuristics like esc to interrupt) and best-effort",
  "  mirroring of the transcript.",
  "",
  "✻ Worked for 14m 36s",
  "                                       ✘ Auto-update failed · Run claude doctor",
  "────────────────────────────────────────────────────────────────────────────────",
  "❯ Add this comparison to the gateway docs",
  "────────────────────────────────────────────────────────────────────────────────",
  "  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents",
].join("\n");

const BUSY_PANE = [
  "  Reading the plan and starting on the first task now.",
  "",
  "✻ Synthesizing… (8s · ↓ 1.2k tokens · esc to interrupt)",
  "────────────────────────────────────────────────────────────────────────────────",
  "❯ ",
  "────────────────────────────────────────────────────────────────────────────────",
  "  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents",
].join("\n");

test("isBusy ignores a busy phrase in claude's answer prose (reads only the live footer)", () => {
  expect(isBusy(IDLE_PANE_WITH_BUSY_PROSE)).toBe(false); // idle despite 'esc to interrupt' in the prose
  expect(isIdlePrompt(IDLE_PANE_WITH_BUSY_PROSE)).toBe(true);
});

test("isBusy still detects the live working footer just above the input box", () => {
  expect(isBusy(BUSY_PANE)).toBe(true);
  expect(isIdlePrompt(BUSY_PANE)).toBe(false);
});

test("sessionExists maps has-session exit code", () => {
  expect(sessionExists(fakeRun({ "has-session": { stdout: "", exitCode: 0 } }).run, "r")).toBe(true);
  expect(sessionExists(fakeRun({}).run, "r")).toBe(false);
});

test("spawnClaudeSession creates detached session in workdir and returns the pane id", () => {
  const { run, calls } = fakeRun({
    "new-session": { stdout: "", exitCode: 0 },
    "list-panes": { stdout: "%7\n", exitCode: 0 },
  });
  expect(spawnClaudeSession(run, "meta-harness", "/w")).toBe("%7");
  expect(calls[0]).toEqual(["new-session", "-d", "-s", "meta-harness", "-c", "/w", "-e", "SLACK_GATEWAY_SESSION=1", "claude"]);
  expect(calls[1]).toEqual(["list-panes", "-t", "=meta-harness", "-F", "#{pane_id}"]);
});

test("spawnClaudeSession appends extra claude args (e.g. --resume) after the binary", () => {
  const { run, calls } = fakeRun({ "new-session": { stdout: "", exitCode: 0 }, "list-panes": { stdout: "%7\n", exitCode: 0 } });
  spawnClaudeSession(run, "proj", "/w", ["--resume", "abc"]);
  expect(calls[0]).toEqual(["new-session", "-d", "-s", "proj", "-c", "/w", "-e", "SLACK_GATEWAY_SESSION=1", "claude", "--resume", "abc"]);
});

test("spawnClaudeSession throws when tmux fails or pane can't be resolved", () => {
  expect(() => spawnClaudeSession(fakeRun({}).run, "r", "/w")).toThrow(/new-session failed/);
  const noPane = fakeRun({ "new-session": { stdout: "", exitCode: 0 }, "list-panes": { stdout: "", exitCode: 0 } });
  expect(() => spawnClaudeSession(noPane.run, "r", "/w")).toThrow(/pane/);
});

test("waitForPrompt polls until the empty input box appears; times out to false", async () => {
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

test("waitForPrompt does NOT match the trust dialog's ❯, accepts it once, then matches the real box", async () => {
  const trust = "  Is this a project you trust?\n❯ 1. Yes, I trust this folder\n  2. No, exit\n";
  const ready = "welcome\n❯ \n";
  const calls: string[][] = [];
  let step = 0;
  const run: Run = (args) => {
    calls.push(args);
    if (args[0] !== "capture-pane") return { stdout: "", exitCode: 0 }; // send-keys
    return { stdout: step++ === 0 ? trust : ready, exitCode: 0 };       // trust screen first, then ready
  };
  expect(await waitForPrompt(run, "r", 1000, async () => {})).toBe(true);
  // exactly one Enter was sent to accept trust, targeting the bare session name (not =r)
  const enters = calls.filter((c) => c[0] === "send-keys");
  expect(enters).toEqual([["send-keys", "-t", "r", "Enter"]]);
});

test("capturePane returns pane text, empty on error", () => {
  expect(capturePane(fakeRun({ "capture-pane": { stdout: "hi\n❯", exitCode: 0 } }).run, "r")).toBe("hi\n❯");
  expect(capturePane(fakeRun({}).run, "r")).toBe("");
});

test("injectPrompt clears+types once (no dup on retry) and submits, surviving a dropped keystroke", async () => {
  let box = "";
  const submitted: string[] = [];
  let typeDropFirst = true;  // model: the first type keystroke after paint is dropped
  let enterDropFirst = true; // model: the first Enter is dropped too
  const run: Run = (args) => {
    const rest = args.slice(1);
    if (args[0] === "send-keys") {
      if (rest.includes("C-u")) box = "";
      else if (rest.includes("--")) { if (typeDropFirst) typeDropFirst = false; else box = rest[rest.indexOf("--") + 1] ?? ""; }
      else if (rest.includes("Enter")) { if (enterDropFirst) enterDropFirst = false; else { if (box) submitted.push(box); box = ""; } }
      return { stdout: "", exitCode: 0 };
    }
    if (args[0] === "capture-pane") return { stdout: `❯ ${box}\n`, exitCode: 0 };
    return { stdout: "", exitCode: 1 };
  };
  expect(await injectPrompt(run, "s", "hello world", async () => {})).toBe(true);
  expect(submitted).toEqual(["hello world"]); // typed exactly once, submitted exactly once
});

test("waitForPrompt does not treat a busy claude (empty box + 'esc to interrupt') as ready", async () => {
  let n = 0;
  // busy for the first 2 polls (box shown but generating), then genuinely idle
  const run: Run = (args) => args[0] === "capture-pane"
    ? { stdout: ++n <= 2 ? "working…\n❯ \n  esc to interrupt\n" : "done\n❯ \n", exitCode: 0 }
    : { stdout: "", exitCode: 0 };
  expect(await waitForPrompt(run, "r", 2000, async () => {})).toBe(true);
  expect(n).toBe(3); // waited past the 2 busy polls
});

test("waitForPrompt keeps waiting through a long busy task (resets the timeout while busy)", async () => {
  let n = 0;
  // busy for 100 polls (a long turn), then idle — far longer than the 300ms nominal timeout
  const run: Run = (args) => args[0] === "capture-pane"
    ? { stdout: ++n <= 100 ? "working…\n❯ \n  esc to interrupt\n" : "done\n❯ \n", exitCode: 0 }
    : { stdout: "", exitCode: 0 };
  let clock = 0;
  const ok = await waitForPrompt(run, "r", 300, async () => { clock += 250; }, () => clock);
  expect(ok).toBe(true);       // did NOT time out despite busy time >> 300ms
  expect(n).toBe(101);         // waited the whole task out
});

test("injectPrompt returns false when the text never lands in the box", async () => {
  const run: Run = (args) => args[0] === "capture-pane" ? { stdout: "❯ \n", exitCode: 0 } : { stdout: "", exitCode: 0 };
  expect(await injectPrompt(run, "s", "never appears", async () => {})).toBe(false); // box always empty → give up
});
