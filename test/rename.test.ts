import { test, expect } from "bun:test";
import { freshDb } from "./helpers.ts";
import * as reg from "../src/registry.ts";
import * as groups from "../src/groups.ts";
import { addMember } from "../src/channels.ts";

test("renameAgent rewrites the id across agents, memberships, cursors, delivered", () => {
  const db = freshDb();
  reg.registerAgent(db, { id: "boss", name: "boss" });
  const ch = groups.createGroup(db, "ops").channelId;
  addMember(db, ch, "boss", false);
  reg.setCursor(db, ch, "boss", 3);
  reg.setDelivered(db, ch, "boss", 4);

  reg.renameAgent(db, "boss", "main-ct");

  expect(reg.getAgent(db, "boss")).toBeNull();
  const renamed = reg.getAgent(db, "main-ct")!;
  expect(renamed).not.toBeNull();
  expect(renamed.card.id).toBe("main-ct"); // card_json patched too
  expect(renamed.card.name).toBe("main-ct"); // name == old id is patched too

  // membership moved
  expect(groups.listGroups(db)).toEqual([{ name: "ops", members: ["main-ct"] }]);
  // cursor + delivered moved
  expect(reg.getCursor(db, ch, "main-ct")).toBe(3);
  expect(reg.getDelivered(db, ch, "main-ct")).toBe(4);
  expect(reg.getCursor(db, ch, "boss")).toBe(0);
  expect(reg.getDelivered(db, ch, "boss")).toBe(0);
});

test("renameAgent rejects a collision and a missing agent", () => {
  const db = freshDb();
  reg.registerAgent(db, { id: "boss", name: "boss" });
  reg.registerAgent(db, { id: "taken", name: "taken" });
  expect(() => reg.renameAgent(db, "boss", "taken")).toThrow(); // newId exists
  expect(() => reg.renameAgent(db, "ghost", "main-ct")).toThrow(); // oldId missing
});
