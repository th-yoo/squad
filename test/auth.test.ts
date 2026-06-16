import { test, expect } from "bun:test";
import { openDb } from "../src/db.ts";
import * as reg from "../src/registry.ts";
import { resolveAuth, bearerFrom } from "../src/auth.ts";

const vcfg = { workdirRoot: "/work", allowedTools: ["Read"], envDenylist: ["PATH"] };

test("admin token → admin tier", () => {
  const db = openDb(":memory:");
  expect(resolveAuth(db, "ADMIN", "ADMIN")).toEqual({ tier: "admin" });
});

test("per-agent token → agent tier scoped to that id", () => {
  const db = openDb(":memory:");
  const { token } = reg.registerAgent(db, vcfg, { id: "w", name: "w", spawn: { mode: "resumable", cwd: "/work/w" }, autoSpawn: true });
  expect(resolveAuth(db, "ADMIN", token)).toEqual({ tier: "agent", agentId: "w" });
});

test("unknown token → null; empty admin token never matches", () => {
  const db = openDb(":memory:");
  expect(resolveAuth(db, "ADMIN", "nope")).toBeNull();
  expect(resolveAuth(db, "", "")).toBeNull();
});

test("bearerFrom parses Authorization header", () => {
  expect(bearerFrom(new Headers({ Authorization: "Bearer xyz" }))).toBe("xyz");
  expect(bearerFrom(new Headers())).toBeNull();
});
