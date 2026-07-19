import { test, expect } from "bun:test";
import { paneMode } from "../src/spawn.ts";

test("paneMode parses every Shift+Tab footer variant", () => {
  expect(paneMode("❯ \n  ⏸ manual mode on · gh auth login for PR status · ← for agents")).toBe("manual");
  expect(paneMode("  ⏵⏵ accept edits on (shift+tab to cycle) · gh auth login")).toBe("accept edits");
  expect(paneMode("  ⏸ plan mode on (shift+tab to cycle)")).toBe("plan");
  expect(paneMode("  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents")).toBe("auto");
});

test("paneMode returns empty when no footer is visible", () => {
  expect(paneMode("❯ 1. Yes, I trust this folder\n Enter to confirm")).toBe("");
  expect(paneMode("")).toBe("");
});
