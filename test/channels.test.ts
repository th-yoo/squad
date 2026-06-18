import { test, expect } from "bun:test";
import { openDb } from "../src/db.ts";
import * as ch from "../src/channels.ts";
import * as reg from "../src/registry.ts";

const cfg = { workdirRoot: "/work", allowedTools: ["Read"], envDenylist: ["PATH"], turnBudget: 3 };
function seed(db: any, ids: string[], autoSpawn = true) {
  for (const id of ids) reg.registerAgent(db, cfg, { id, name: id, spawn: { mode: "resumable", cwd: `/work/${id}` }, autoSpawn });
}

test("createRoom adds members and sets budget", () => {
  const db = openDb(":memory:"); seed(db, ["a", "b"]);
  const c = ch.createRoom(db, cfg, "room1", ["a", "b"]);
  expect(c.kind).toBe("room");
  expect(ch.recipients(db, c.id).sort()).toEqual(["a", "b"]);
  expect(ch.getChannel(db, c.id)!.turnBudget).toBe(3);
});

test("getOrCreateDm is idempotent regardless of arg order", () => {
  const db = openDb(":memory:"); seed(db, ["a", "b"]);
  const c1 = ch.getOrCreateDm(db, cfg, "B", "a");
  const c2 = ch.getOrCreateDm(db, cfg, "a", "b");
  expect(c1.id).toBe(c2.id);
  expect(c1.kind).toBe("dm");
  expect(ch.recipients(db, c1.id).sort()).toEqual(["a", "b"]);
});

test("recipientInfos excludes the sender and carries autoSpawn/spawnDisabled", () => {
  const db = openDb(":memory:");
  seed(db, ["a"]); seed(db, ["master"], false);
  const c = ch.createRoom(db, cfg, "r", ["a", "master"]);
  db.run("UPDATE agents SET spawn_disabled=1 WHERE id=?", ["a"]);   // vestigial column, set directly
  const infos = ch.recipientInfos(db, c.id, "master");
  expect(infos.map((i) => i.agentId)).toEqual(["a"]);
  expect(infos[0]!.spawnDisabled).toBe(true);
});

test("addMember initializes cursor+delivered to current max (no backfill)", () => {
  const db = openDb(":memory:"); seed(db, ["a", "b"]);
  const c = ch.createRoom(db, cfg, "r", ["a"]);
  db.run("UPDATE channels SET next_seq=6 WHERE id=?", [c.id]); // pretend 5 messages exist
  ch.addMember(db, c.id, "b", false);
  expect(reg.getCursor(db, c.id, "b")).toBe(5);
  expect(reg.getDelivered(db, c.id, "b")).toBe(5);
});

test("chargeTurnBudget decrements once and refuses at zero", () => {
  const db = openDb(":memory:"); seed(db, ["a", "b"]);
  const c = ch.createRoom(db, cfg, "r", ["a", "b"]); // budget 3
  expect(ch.chargeTurnBudget(db, c.id)).toBe(true);  // 2
  expect(ch.chargeTurnBudget(db, c.id)).toBe(true);  // 1
  expect(ch.chargeTurnBudget(db, c.id)).toBe(true);  // 0
  expect(ch.chargeTurnBudget(db, c.id)).toBe(false); // exhausted
  ch.grantBudget(db, c.id, 5);
  expect(ch.chargeTurnBudget(db, c.id)).toBe(true);
});
