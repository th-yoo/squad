import { test, expect } from "bun:test";
import { loadConfig } from "../src/config.ts";

test("loadConfig defaults: home under ~/.a2a, db under home, empty permission mode", () => {
  const c = loadConfig({ HOME: "/home/u" });
  expect(c.home).toBe("/home/u/.a2a");
  expect(c.dbPath).toBe("/home/u/.a2a/a2a.db");
  expect(c.port).toBe(4319);
  expect(c.permissionMode).toBe("");
  expect(c.turnBudget).toBe(20);
});

test("loadConfig honors overrides", () => {
  const c = loadConfig({ HOME: "/home/u", A2A_HOME: "/tmp/a2a", A2A_DB_PATH: "/tmp/x.db", A2A_PERMISSION_MODE: "acceptEdits", A2A_PORT: "5000" });
  expect(c.home).toBe("/tmp/a2a");
  expect(c.dbPath).toBe("/tmp/x.db");
  expect(c.permissionMode).toBe("acceptEdits");
  expect(c.port).toBe(5000);
});
