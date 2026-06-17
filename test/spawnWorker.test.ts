import { test, expect } from "bun:test";
import { FakeSpawnWorker } from "./helpers.ts";
import { buildArgv } from "../src/spawnWorker.ts";

test("FakeSpawnWorker records calls and returns scripted results", async () => {
  const w = new FakeSpawnWorker();
  w.onRun = () => ({ exitCode: 1, sessionId: null, pid: 9, stdout: "", stderr: "boom", timedOut: false });
  const res = await w.run({
    agentId: "a", sessionId: null, uuid: "u1", prompt: "go", cwd: "/work/a",
    env: {}, timeoutMs: 1000, claudeBin: "claude",
  });
  expect(res.exitCode).toBe(1);
  expect(w.calls[0]!.uuid).toBe("u1");
});

test("buildArgv uses --session-id on first spawn and --resume thereafter", () => {
  const first = buildArgv({ agentId: "a", sessionId: null, uuid: "u1", prompt: "go", cwd: "/w", env: {}, timeoutMs: 1, claudeBin: "claude" });
  expect(first).toContain("--session-id"); expect(first).toContain("u1");
  expect(first).toContain("-p"); expect(first).toContain("go");

  const resumed = buildArgv({ agentId: "a", sessionId: "sid", uuid: "u1", prompt: "go", cwd: "/w", env: {}, timeoutMs: 1, claudeBin: "claude" });
  expect(resumed).toContain("--resume"); expect(resumed).toContain("sid");
  expect(resumed).not.toContain("--session-id");
});

test("buildArgv always grants scoped Bash(squad:*), merges card tools, and adds permission mode", () => {
  const argv = buildArgv({ agentId: "a", sessionId: null, uuid: "u", prompt: "go", cwd: "/w", env: {}, timeoutMs: 1, claudeBin: "claude", allowedTools: ["Read"], permissionMode: "acceptEdits" });
  const ti = argv.indexOf("--allowedTools");
  expect(argv[ti + 1]).toBe("Bash(squad:*),Read");
  expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
  expect(argv).not.toContain("--dangerously-skip-permissions");
});

test("buildArgv grants Bash(squad:*) with no card tools and omits permission-mode when unset", () => {
  const argv = buildArgv({ agentId: "a", sessionId: null, uuid: "u", prompt: "go", cwd: "/w", env: {}, timeoutMs: 1, claudeBin: "claude" });
  expect(argv[argv.indexOf("--allowedTools") + 1]).toBe("Bash(squad:*)");
  expect(argv).not.toContain("--permission-mode");
});
