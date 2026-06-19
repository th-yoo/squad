import { test, expect } from "bun:test";
import { freshDb } from "./helpers.ts";
import * as reg from "../src/registry.ts";

test("registerAgent stores a card", () => {
  const db = freshDb();
  const { card } = reg.registerAgent(db, { id: "Worker1", name: "W1" });
  expect(card.id).toBe("worker1"); // normalized
  const a = reg.getAgent(db, "worker1")!;
  expect(a.id).toBe("worker1");
  expect(a.name).toBe("W1");
  expect(a.card.id).toBe("worker1");
});

test("re-register replaces the card", () => {
  const db = freshDb();
  reg.registerAgent(db, { id: "w", name: "first" });
  reg.registerAgent(db, { id: "w", name: "second", description: "updated" });
  const a = reg.getAgent(db, "w")!;
  expect(a.name).toBe("second");
  expect(a.card.description).toBe("updated");
  expect(reg.listAgents(db).length).toBe(1);
});

test("getAgent returns null for an unknown id", () => {
  const db = freshDb();
  expect(reg.getAgent(db, "nobody")).toBeNull();
});

test("cursor and delivered get/advance are independent", () => {
  const db = freshDb();
  reg.setCursor(db, "c", "w", 5);
  reg.setDelivered(db, "c", "w", 7);
  expect(reg.getCursor(db, "c", "w")).toBe(5);
  expect(reg.getDelivered(db, "c", "w")).toBe(7);
  expect(reg.getCursor(db, "c", "other")).toBe(0); // default
});
