import { test, expect } from "bun:test";
import { freshDb } from "./helpers.ts";
import * as groups from "../src/groups.ts";
import * as ch from "../src/channels.ts";

test("createGroup is idempotent by name", () => {
  const db = freshDb();
  const g1 = groups.createGroup(db, "company");
  const g2 = groups.createGroup(db, "company"); // idempotent: same channel id
  expect(g1.channelId).toBe(g2.channelId);
  expect(g1.name).toBe("company");
  expect(g1.channelId).toBe("group_company");
});

test("createGroup lowercases the name and rejects invalid names", () => {
  const db = freshDb();
  const g = groups.createGroup(db, "Platoon1");
  expect(g.name).toBe("platoon1");
  expect(groups.resolveGroupId(db, "PLATOON1")).toBe(g.channelId); // lookups normalize too
  expect(() => groups.createGroup(db, "bad name")).toThrow();
  expect(() => groups.createGroup(db, "no/slash")).toThrow();
});

test("resolveGroupId / getGroup", () => {
  const db = freshDb();
  groups.createGroup(db, "platoon1");
  expect(groups.resolveGroupId(db, "platoon1")).toBeTruthy();
  expect(groups.resolveGroupId(db, "missing")).toBeNull();
  expect(groups.getGroup(db, "platoon1")!.name).toBe("platoon1");
  expect(groups.getGroup(db, "missing")).toBeNull();
});

test("listGroups reports each group's members", () => {
  const db = freshDb();
  const g = groups.createGroup(db, "squadA");
  ch.addMember(db, g.channelId, "sqdA", false);
  ch.addMember(db, g.channelId, "rifleman1", false);
  const list = groups.listGroups(db);
  const squad = list.find((x) => x.name === "squada")!;
  expect(squad.members.sort()).toEqual(["rifleman1", "sqda"]);
});

test("an agent can belong to more than one group (recursive 1-vs-N)", () => {
  const db = freshDb();
  const company = groups.createGroup(db, "company");
  ch.addMember(db, company.channelId, "boss", false);
  ch.addMember(db, company.channelId, "plt1", false); // plt1 is a member in company
  const platoon = groups.createGroup(db, "platoon1");
  ch.addMember(db, platoon.channelId, "plt1", false); // plt1 also leads platoon1
  ch.addMember(db, platoon.channelId, "rifleman1", false);

  const list = groups.listGroups(db);
  const co = list.find((x) => x.name === "company")!;
  const plt = list.find((x) => x.name === "platoon1")!;
  expect(co.members).toContain("plt1");
  expect(plt.members.sort()).toEqual(["plt1", "rifleman1"]);
});

test("deleteGroup removes the group and returns its member ids", () => {
  const db = freshDb();
  const g = groups.createGroup(db, "doomed");
  ch.addMember(db, g.channelId, "a", false);
  ch.addMember(db, g.channelId, "b", false);
  const removed = groups.deleteGroup(db, "doomed").sort();
  expect(removed).toEqual(["a", "b"]);
  expect(groups.getGroup(db, "doomed")).toBeNull();
  expect(groups.resolveGroupId(db, "doomed")).toBeNull();
  expect(ch.isMember(db, g.channelId, "a")).toBe(false);
});

test("deleteGroup on a missing group is a no-op returning []", () => {
  const db = freshDb();
  expect(groups.deleteGroup(db, "ghost")).toEqual([]);
});
