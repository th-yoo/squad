import { test, expect } from "bun:test";
import { openDb } from "../src/db.ts";
import * as reg from "../src/registry.ts";

const cfg = { workdirRoot: "/work", allowedTools: ["Read"], envDenylist: ["PATH"] };
const card = (id: string, autoSpawn = true) => ({
  id, name: id, spawn: { mode: "resumable" as const, cwd: `/work/${id}` }, autoSpawn,
});

test("registerAgent stores a card and returns a verifiable token", () => {
  const db = openDb(":memory:");
  const { token } = reg.registerAgent(db, cfg, card("worker1"));
  expect(token).toBeTruthy();
  expect(reg.verifyToken(db, token)).toBe("worker1");
  expect(reg.verifyToken(db, "wrong")).toBeNull();
  const a = reg.getAgent(db, "worker1")!;
  expect(a.autoSpawn).toBe(true);
  expect(a.spawnDisabled).toBe(false);
});

test("re-register replaces card, re-mints token, clears spawn_disabled", () => {
  const db = openDb(":memory:");
  reg.registerAgent(db, cfg, card("w"));
  reg.setSpawnDisabled(db, "w", true);
  const first = reg.getAgent(db, "w")!.tokenHash;
  const { token } = reg.registerAgent(db, cfg, card("w", false));
  expect(reg.getAgent(db, "w")!.autoSpawn).toBe(false);
  expect(reg.getAgent(db, "w")!.spawnDisabled).toBe(false);
  expect(reg.getAgent(db, "w")!.tokenHash).not.toBe(first);
  expect(reg.verifyToken(db, token)).toBe("w");
});

test("session id get/set", () => {
  const db = openDb(":memory:");
  reg.registerAgent(db, cfg, card("w"));
  expect(reg.getSessionId(db, "w")).toBeNull();
  reg.setSessionId(db, "w", "uuid-123");
  expect(reg.getSessionId(db, "w")).toBe("uuid-123");
});

test("cursor and delivered get/advance are independent", () => {
  const db = openDb(":memory:");
  reg.setCursor(db, "c", "w", 5);
  reg.setDelivered(db, "c", "w", 7);
  expect(reg.getCursor(db, "c", "w")).toBe(5);
  expect(reg.getDelivered(db, "c", "w")).toBe(7);
  expect(reg.getCursor(db, "c", "other")).toBe(0); // default
});
