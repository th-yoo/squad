import { test, expect } from "bun:test";
import { openDb } from "../src/db.ts";
import * as reg from "../src/registry.ts";

const cfg = { workdirRoot: "/work", allowedTools: ["Read"], envDenylist: ["PATH"] };
const card = (id: string, autoSpawn = true) => ({
  id, name: id, spawn: { mode: "resumable" as const, cwd: `/work/${id}` }, autoSpawn,
});

test("registerAgent stores a card and returns a token", () => {
  const db = openDb(":memory:");
  const { token } = reg.registerAgent(db, cfg, card("worker1"));
  expect(token).toBeTruthy();
  const a = reg.getAgent(db, "worker1")!;
  expect(a.id).toBe("worker1");
  expect(a.autoSpawn).toBe(true);
});

test("re-register replaces the card and re-mints the token", () => {
  const db = openDb(":memory:");
  reg.registerAgent(db, cfg, card("w"));
  const first = reg.getAgent(db, "w")!.tokenHash;
  reg.registerAgent(db, cfg, card("w", false));
  expect(reg.getAgent(db, "w")!.autoSpawn).toBe(false);
  expect(reg.getAgent(db, "w")!.tokenHash).not.toBe(first);
});

test("cursor and delivered get/advance are independent", () => {
  const db = openDb(":memory:");
  reg.setCursor(db, "c", "w", 5);
  reg.setDelivered(db, "c", "w", 7);
  expect(reg.getCursor(db, "c", "w")).toBe(5);
  expect(reg.getDelivered(db, "c", "w")).toBe(7);
  expect(reg.getCursor(db, "c", "other")).toBe(0); // default
});
