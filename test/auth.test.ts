import { test, expect } from "bun:test";
import { resolveAgent } from "../src/auth.ts";

test("resolveAgent reads the trusted X-A2A-Agent header", () => {
  expect(resolveAgent(new Headers({ "X-A2A-Agent": "alice" }))).toBe("alice");
  expect(resolveAgent(new Headers({ "X-A2A-Agent": "  bob  " }))).toBe("bob");
  expect(resolveAgent(new Headers())).toBeNull();
  expect(resolveAgent(new Headers({ "X-A2A-Agent": "" }))).toBeNull();
});
