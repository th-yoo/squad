import { test, expect } from "bun:test";
import { loadConfig } from "../src/config.ts";

test("loadConfig defaults: home under ~/.squad, db under home", () => {
  const c = loadConfig({ HOME: "/home/u" });
  expect(c.home).toBe("/home/u/.squad");
  expect(c.dbPath).toBe("/home/u/.squad/squad.db");
  expect(c.port).toBe(4319);
  expect(c.turnBudget).toBe(20);
});

test("loadConfig honors overrides", () => {
  const c = loadConfig({ HOME: "/home/u", SQUAD_HOME: "/tmp/squad", SQUAD_DB_PATH: "/tmp/x.db", SQUAD_PORT: "5000" });
  expect(c.home).toBe("/tmp/squad");
  expect(c.dbPath).toBe("/tmp/x.db");
  expect(c.port).toBe(5000);
});
