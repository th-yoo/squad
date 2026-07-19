import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeMode, readMode } from "../src/policy.ts";

test("mode defaults to normal, round-trips auto, keyed by sessionKey", () => {
  const dir = mkdtempSync(join(tmpdir(), "acp-pol-"));
  expect(readMode(dir, "agent:proj:main")).toBe("normal"); // default when unset
  writeMode(dir, "agent:proj:main", "auto");
  expect(readMode(dir, "agent:proj:main")).toBe("auto");
  expect(readMode(dir, "agent:other:main")).toBe("normal"); // isolation per session
  writeMode(dir, "agent:proj:main", "normal");
  expect(readMode(dir, "agent:proj:main")).toBe("normal");
});
