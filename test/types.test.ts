import { test, expect } from "bun:test";
import { validateAgentCard, normalizeId, sendBodySchema } from "../src/types.ts";

const cfg = {
  workdirRoot: "/work", allowedTools: ["Read", "Bash"],
  envDenylist: ["LD_PRELOAD", "PATH"],
};

test("normalizeId lowercases and rejects bad chars", () => {
  expect(normalizeId("Master")).toBe("master");
  expect(() => normalizeId("a b")).toThrow();
  expect(() => normalizeId("")).toThrow();
});

test("validateAgentCard accepts a clean card", () => {
  const card = validateAgentCard({
    id: "Worker1", name: "W1",
    spawn: { mode: "resumable", cwd: "/work/w1", allowedTools: ["Read"] },
    autoSpawn: true,
  }, cfg);
  expect(card.id).toBe("worker1");          // normalized
  expect(card.spawn.cwd).toBe("/work/w1");
});

test("validateAgentCard rejects cwd outside workdirRoot", () => {
  expect(() => validateAgentCard(
    { id: "w", name: "W", spawn: { mode: "resumable", cwd: "/etc" }, autoSpawn: true }, cfg
  )).toThrow(/cwd/);
});

test("validateAgentCard rejects denylisted env keys and non-allowlisted tools", () => {
  expect(() => validateAgentCard(
    { id: "w", name: "W", spawn: { mode: "resumable", cwd: "/work/w", env: { LD_PRELOAD: "x" } }, autoSpawn: true }, cfg
  )).toThrow(/env/);
  expect(() => validateAgentCard(
    { id: "w", name: "W", spawn: { mode: "resumable", cwd: "/work/w", allowedTools: ["Danger"] }, autoSpawn: true }, cfg
  )).toThrow(/allowedTools/);
});

test("sendBodySchema requires id and text-or-content", () => {
  const ok = sendBodySchema.parse({ id: "u1", text: "hi" });
  expect(ok.id).toBe("u1");
  expect(() => sendBodySchema.parse({ text: "hi" })).toThrow();
});
