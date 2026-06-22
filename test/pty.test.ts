import { test, expect } from "bun:test";
import { tmuxInjector, paneIdleEmpty, paneBusy, type Run } from "../src/pty.ts";

// fake tmux runner: records every invocation, returns canned output per subcommand.
function fakeRun(opts: { mode?: string; screen?: string; panes?: string } = {}) {
  const calls: string[][] = [];
  const run: Run = (args) => {
    calls.push(args);
    const a = args[0] === "-S" ? args.slice(2) : args; // strip leading socket for sub detection
    if (a[0] === "display-message") return { stdout: (opts.mode ?? "0") + "\n", exitCode: 0 };
    if (a[0] === "capture-pane") return { stdout: opts.screen ?? "❯ \n  ⏵⏵ auto mode on · ← for agents", exitCode: 0 };
    if (a[0] === "list-panes") return { stdout: opts.panes ?? "%1\n%2", exitCode: 0 };
    return { stdout: "", exitCode: 0 };
  };
  return { run, calls };
}
const sendKeys = (calls: string[][]) => calls.map((c) => (c[0] === "-S" ? c.slice(2) : c)).filter((c) => c[0] === "send-keys");

test("inject: bracketed-paste text then Enter (no cancel when not in copy-mode)", () => {
  const { run, calls } = fakeRun({ mode: "0" });
  tmuxInjector(null, "%1", "claude", run).inject("hello");
  const sk = sendKeys(calls);
  const literal = sk.find((c) => c.includes("-l"))!;
  expect(literal[literal.indexOf("-l") + 1]).toBe("\x1b[200~hello\x1b[201~"); // wrapped in bracketed paste
  expect(sk.some((c) => c.includes("Enter"))).toBe(true);
  expect(sk.some((c) => c.includes("cancel"))).toBe(false); // not scrolled → no cancel
});

test("inject: exits copy-mode BEFORE the paste when the pane is scrolled", () => {
  const { run, calls } = fakeRun({ mode: "1" });
  tmuxInjector(null, "%1", "claude", run).inject("hi");
  const sk = sendKeys(calls);
  const cancelIdx = sk.findIndex((c) => c.includes("cancel"));
  const pasteIdx = sk.findIndex((c) => c.includes("-l"));
  expect(cancelIdx).toBeGreaterThanOrEqual(0);
  expect(cancelIdx).toBeLessThan(pasteIdx);
});

test("ready (claude): true for an idle empty ❯ box; false when busy or non-empty", () => {
  expect(tmuxInjector(null, "%1", "claude", fakeRun({ screen: "❯ \n  ← for agents" }).run).ready()).toBe(true);
  expect(tmuxInjector(null, "%1", "claude", fakeRun({ screen: "❯ \n  esc to interrupt" }).run).ready()).toBe(false);
  expect(tmuxInjector(null, "%1", "claude", fakeRun({ screen: "❯ half-typed\n  ← for agents" }).run).ready()).toBe(false);
});

test("paneIdleEmpty: claude markers (pure, used for calibration)", () => {
  expect(paneIdleEmpty("claude", "❯ \n  ← for agents")).toBe(true);     // idle, empty box
  expect(paneIdleEmpty("claude", "❯ \n  esc to interrupt")).toBe(false); // busy marker present
  expect(paneIdleEmpty("claude", "❯ half-typed")).toBe(false);          // box not empty
  expect(paneIdleEmpty("claude", "no prompt here")).toBe(false);        // no box found
});

test("paneIdleEmpty/isCalibrated: goose is pull-only (no push gate) → always false, deliver.ts skips it", () => {
  // kind=goose is intentionally uncalibrated; receive is pull-only until the goose-serve adapter.
  expect(paneIdleEmpty("goose", "> Enter to send · Ctrl+J newline")).toBe(false);
  expect(paneIdleEmpty("nonsense-kind", "❯ ")).toBe(false);
});

test("paneBusy: detects the claude generating marker; uncalibrated kinds (goose) are never 'busy'", () => {
  expect(paneBusy("claude", "❯ \n  esc to interrupt")).toBe(true);
  expect(paneBusy("claude", "❯ \n  ← for agents")).toBe(false);
  expect(paneBusy("goose", "◒  X  (Ctrl+C to interrupt)")).toBe(false); // no GATE row → not consulted
});

test("tmuxInjector.busy reflects the captured screen (claude)", () => {
  expect(tmuxInjector(null, "%1", "claude", fakeRun({ screen: "❯ \n  esc to interrupt" }).run).busy()).toBe(true);
  expect(tmuxInjector(null, "%1", "claude", fakeRun({ screen: "❯ \n  ← for agents" }).run).busy()).toBe(false);
});

test("alive: reflects list-panes; socket is passed via -S", () => {
  expect(tmuxInjector(null, "%1", "claude", fakeRun({ panes: "%1\n%2" }).run).alive()).toBe(true);
  expect(tmuxInjector(null, "%9", "claude", fakeRun({ panes: "%1\n%2" }).run).alive()).toBe(false);
  const { run, calls } = fakeRun({ panes: "%1" });
  tmuxInjector("/tmp/tmux-1000/default", "%1", "claude", run).alive();
  expect(calls[0]!.slice(0, 2)).toEqual(["-S", "/tmp/tmux-1000/default"]);
});
