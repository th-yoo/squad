import { test, expect } from "bun:test";
import {
  hasApproveHook, withApproveHook, withoutApproveHook,
  hasPluginLink, withPluginLink, withoutPluginLink, renderPlist,
} from "../src/install-steps.ts";

const HOOK = "/repo/hooks/acp-approve.sh";

test("withApproveHook appends to an existing matcher group and is idempotent", () => {
  const settings = {
    model: "m",
    hooks: { PreToolUse: [{ matcher: "Bash|Edit", hooks: [{ type: "command", command: "sh /other.sh", timeout: 310 }] }] },
  };
  const once = withApproveHook(settings, HOOK);
  expect(hasApproveHook(once, HOOK)).toBe(true);
  expect(once.hooks.PreToolUse).toHaveLength(1);              // joined the existing group
  expect(once.hooks.PreToolUse[0].hooks).toHaveLength(2);     // old hook preserved
  expect(once.model).toBe("m");                               // unrelated keys untouched
  expect(withApproveHook(once, HOOK)).toBe(once);             // idempotent (same object back)
  expect(hasApproveHook(settings, HOOK)).toBe(false);         // input not mutated
});

test("withApproveHook creates the PreToolUse group when none exists", () => {
  const out = withApproveHook({}, HOOK);
  expect(hasApproveHook(out, HOOK)).toBe(true);
  expect(out.hooks.PreToolUse[0].matcher).toContain("Bash");
});

test("withoutApproveHook removes only our hook; empty groups are dropped", () => {
  const shared = withApproveHook({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "sh /other.sh" }] }] } }, HOOK);
  const cleaned = withoutApproveHook(shared, HOOK);
  expect(hasApproveHook(cleaned, HOOK)).toBe(false);
  expect(cleaned.hooks.PreToolUse[0].hooks[0].command).toContain("/other.sh"); // other hook kept
  const solo = withoutApproveHook(withApproveHook({}, HOOK), HOOK);
  expect(solo.hooks?.PreToolUse).toBeUndefined();             // empty group + list dropped
});

test("plugin link add/remove round-trips and preserves other plugins config", () => {
  const cfg = { plugins: { entries: { slack: { enabled: true } } } };
  const linked = withPluginLink(cfg, "/repo");
  expect(hasPluginLink(linked, "/repo")).toBe(true);
  expect(linked.plugins.entries.slack.enabled).toBe(true);
  const unlinked = withoutPluginLink(linked, "/repo");
  expect(hasPluginLink(unlinked, "/repo")).toBe(false);
  expect(unlinked.plugins.entries.slack.enabled).toBe(true);
  expect(unlinked.plugins.load?.paths).toBeUndefined();
});

test("renderPlist points launchd at this repo's launch script and log path", () => {
  const p = renderPlist("/repo", "/home/u");
  expect(p).toContain("<string>com.squad.ccacp</string>");
  expect(p).toContain("/repo/scripts/ccacp-launchd.sh");
  expect(p).toContain("/home/u/.openclaw-ccacp/gateway.log");
});
