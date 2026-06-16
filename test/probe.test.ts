import { test, expect } from "bun:test";
import { probeClaude } from "../src/index.ts";

test("probeClaude requires both --session-id and --resume in help output", () => {
  expect(probeClaude("usage: claude ... --session-id <uuid> ... --resume <id> ...")).toBe(true);
  expect(probeClaude("usage: claude ... --resume <id> ...")).toBe(false);
  expect(probeClaude("")).toBe(false);
});
