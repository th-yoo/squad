import { test, expect } from "bun:test";
import { resolveAgent } from "../src/auth.ts";

test("resolveAgent reads the trusted X-Squad-Agent header", () => {
  expect(resolveAgent(new Headers({ "X-Squad-Agent": "alice" }))).toBe("alice");
  expect(resolveAgent(new Headers({ "X-Squad-Agent": "  bob  " }))).toBe("bob");
  expect(resolveAgent(new Headers())).toBeNull();
  expect(resolveAgent(new Headers({ "X-Squad-Agent": "" }))).toBeNull();
});
