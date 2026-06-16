import { test, expect } from "bun:test";
import { openDb } from "../src/db.ts";
import * as groups from "../src/groups.ts";
import * as ch from "../src/channels.ts";

const cfg = { turnBudget: 20 };

test("createGroup is idempotent by name and seats the master as a member", () => {
  const db = openDb(":memory:");
  const g1 = groups.createGroup(db, cfg, "company", "boss");
  const g2 = groups.createGroup(db, cfg, "company", "boss"); // idempotent
  expect(g1.channelId).toBe(g2.channelId);
  expect(g1.name).toBe("company");
  expect(g1.masterId).toBe("boss");
  expect(ch.isMember(db, g1.channelId, "boss")).toBe(true);
});

test("resolveGroupId / getGroup", () => {
  const db = openDb(":memory:");
  groups.createGroup(db, cfg, "platoon1", null);
  expect(groups.resolveGroupId(db, "platoon1")).toBeTruthy();
  expect(groups.resolveGroupId(db, "missing")).toBeNull();
  expect(groups.getGroup(db, "platoon1")!.masterId).toBeNull();
});

test("joinGroup adds a member; setMaster updates the coordinator", () => {
  const db = openDb(":memory:");
  const g = groups.createGroup(db, cfg, "squadA", "sqdA");
  groups.joinGroup(db, "squadA", "rifleman1");
  expect(ch.recipients(db, g.channelId).sort()).toEqual(["rifleman1", "sqda"]);
  groups.setMaster(db, "squadA", "sqdA2");
  expect(groups.getGroup(db, "squadA")!.masterId).toBe("sqda2");
});

test("an agent can be master of one group and slave in another (recursive 1-vs-N)", () => {
  const db = openDb(":memory:");
  groups.createGroup(db, cfg, "company", "boss");
  groups.joinGroup(db, "company", "plt1");        // plt1 is a slave in company
  groups.createGroup(db, cfg, "platoon1", "plt1"); // plt1 is the master of platoon1
  const list = groups.listGroups(db);
  const company = list.find((x) => x.name === "company")!;
  const platoon = list.find((x) => x.name === "platoon1")!;
  expect(company.members).toContain("plt1");
  expect(platoon.masterId).toBe("plt1");
});
