import { test, expect } from "bun:test";
import { loadConfig } from "../src/config.ts";

test("loadConfig applies defaults when env is empty", () => {
  const c = loadConfig({});
  expect(c.port).toBe(4319);
  expect(c.dbPath).toBe("a2a.db");
  expect(c.maxConcurrentSlaves).toBe(4);
  expect(c.turnBudget).toBe(20);
  expect(c.adminToken).toBe(""); // empty until provisioned
  expect(c.claudeBin).toBe("claude");
});

test("loadConfig reads overrides and parses numbers/lists", () => {
  const c = loadConfig({
    A2A_PORT: "5000", A2A_ADMIN_TOKEN: "secret",
    A2A_MAX_CONCURRENT_SLAVES: "8", A2A_ALLOWED_TOOLS: "Read,Bash,Edit",
  });
  expect(c.port).toBe(5000);
  expect(c.adminToken).toBe("secret");
  expect(c.maxConcurrentSlaves).toBe(8);
  expect(c.allowedTools).toEqual(["Read", "Bash", "Edit"]);
});
