import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Run } from "../src/run.ts";
import { buildRuntime } from "../src/runtime.ts";
import { decodeHandle } from "../src/session-state.ts";
import { readMode } from "../src/policy.ts";

function harness() {
  const calls: string[][] = [];
  let up = false;
  const run: Run = (a) => {
    calls.push(a);
    if (a[0] === "has-session") return { stdout: "", exitCode: up ? 0 : 1 };
    if (a[0] === "new-session") { up = true; return { stdout: "", exitCode: 0 }; }
    if (a[0] === "list-panes") return { stdout: "%7\n", exitCode: 0 };
    if (a[0] === "capture-pane") return { stdout: "welcome\n❯ \n", exitCode: 0 };
    return { stdout: "", exitCode: 0 };
  };
  const stateDir = mkdtempSync(join(tmpdir(), "acp-rt-"));
  const rt = buildRuntime({
    run, home: "/home/u", stateDir, sleep: async () => {}, promptTimeoutMs: 1000,
    findTranscript: () => join(stateDir, "t.jsonl"),
  });
  writeFileSync(join(stateDir, "t.jsonl"), "");
  return { rt, calls, stateDir };
}

test("ensureSession spawns a tmux claude pane and returns a decodable handle", async () => {
  const { rt, calls } = harness();
  const h = await rt.ensureSession({ sessionKey: "agent:proj:main", agent: "claude", mode: "persistent", cwd: "/w/proj" });
  expect(h.backend).toBe("acp-tmux");
  expect(h.sessionKey).toBe("agent:proj:main");
  expect(calls.some((c) => c[0] === "new-session")).toBe(true);
  expect(decodeHandle(h.runtimeSessionName)).not.toBeNull(); // carries pane (transcriptPath resolved lazily in runTurn)
});

test("ensureSession with resumeSessionId passes --resume to claude", async () => {
  const { rt, calls } = harness();
  await rt.ensureSession({ sessionKey: "agent:proj:main", agent: "claude", mode: "persistent", cwd: "/w/proj", resumeSessionId: "prev-uuid" });
  const spawn = calls.find((c) => c[0] === "new-session")!;
  expect(spawn.join(" ")).toContain("--resume prev-uuid");
});

test("cancel sends Escape to the pane", async () => {
  const { rt, calls } = harness();
  const h = await rt.ensureSession({ sessionKey: "s", agent: "claude", mode: "persistent", cwd: "/w/proj" });
  await rt.cancel({ handle: h, reason: "user" });
  expect(calls.at(-1)).toEqual(["send-keys", "-t", "%7", "Escape"]);
});

test("setMode writes the session's permission mode file and advertises the session/set_mode control", async () => {
  const { rt, stateDir } = harness();
  const h = await rt.ensureSession({ sessionKey: "agent:proj:main", agent: "claude", mode: "persistent", cwd: "/w/proj" });
  await rt.setMode({ handle: h, mode: "auto" });
  expect(readMode(stateDir, "agent:proj:main")).toBe("auto");
  expect(rt.getCapabilities().controls).toContain("session/set_mode"); // C1: real AcpRuntimeControl string
});

test("close with discardPersistentState kills the pane", async () => {
  const { rt, calls } = harness();
  const h = await rt.ensureSession({ sessionKey: "s", agent: "claude", mode: "persistent", cwd: "/w/proj" });
  await rt.close({ handle: h, reason: "done", discardPersistentState: true });
  expect(calls.some((c) => c[0] === "kill-session")).toBe(true);
});
