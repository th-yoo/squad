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
