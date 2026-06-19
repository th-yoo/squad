import { test, expect } from "bun:test";
import { validateAgentCard, normalizeId } from "../src/types.ts";

test("normalizeId lowercases and rejects bad chars", () => {
  expect(normalizeId("Master")).toBe("master");
  expect(() => normalizeId("a b")).toThrow();
  expect(() => normalizeId("")).toThrow();
});

test("validateAgentCard accepts a clean card and normalizes the id", () => {
  const card = validateAgentCard({ id: "Worker1", name: "W1", description: "a worker" });
  expect(card.id).toBe("worker1"); // normalized
  expect(card.name).toBe("W1");
  expect(card.description).toBe("a worker");
});

test("validateAgentCard rejects an invalid id", () => {
  expect(() => validateAgentCard({ id: "bad id", name: "W" })).toThrow();
});

test("validateAgentCard requires a name", () => {
  expect(() => validateAgentCard({ id: "w" })).toThrow();
  expect(() => validateAgentCard({ id: "w", name: "" })).toThrow();
});
