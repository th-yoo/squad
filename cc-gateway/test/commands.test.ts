import { test, expect } from "bun:test";
import { parseCommand, routeCommand } from "../src/commands.ts";

function ctx() {
  const calls: string[] = [];
  const manager = {
    async cancelSession(a: any) { calls.push(`cancel:${a.sessionKey}`); },
    async setSessionRuntimeMode(a: any) { calls.push(`mode:${a.runtimeMode}`); },
    async initializeSession(a: any) { calls.push(`init:${a.resumeSessionId ?? "fresh"}`); },
    async closeSession(a: any) { calls.push(`close:${a.discardPersistentState ? "discard" : "keep"}`); },
  };
  const pane = { snapshot: () => "PANE-SNAP", keys: (ks: string[]) => calls.push(`keys:${ks.join(",")}`) };
  return { calls, c: { sessionKey: "agent:proj:main", manager, pane } };
}

test("parseCommand extracts cmd + args only for ! prefix", () => {
  expect(parseCommand("!history 3")).toEqual({ cmd: "history", args: ["3"] });
  expect(parseCommand("  !stop ")).toEqual({ cmd: "stop", args: [] });
  expect(parseCommand("hello")).toBeNull();
});

test("!help replies with the command list, no manager calls", async () => {
  const { calls, c } = ctx();
  const r = await routeCommand({ cmd: "help", args: [] }, c);
  expect(r.reply).toContain("!auto");
  expect(calls).toEqual([]);
});

test("!stop cancels the session", async () => {
  const { calls, c } = ctx();
  await routeCommand({ cmd: "stop", args: [] }, c);
  expect(calls).toContain("cancel:agent:proj:main");
});

test("!auto on sets runtime mode auto; !auto off sets normal", async () => {
  const { calls, c } = ctx();
  await routeCommand({ cmd: "auto", args: ["on"] }, c);
  await routeCommand({ cmd: "auto", args: ["off"] }, c);
  expect(calls).toEqual(["mode:auto", "mode:normal"]);
});

test("!new discards state then re-initializes fresh", async () => {
  const { calls, c } = ctx();
  await routeCommand({ cmd: "new", args: [] }, c);
  expect(calls).toEqual(["close:discard", "init:fresh"]);
});

test("bare !resume lists sessions (newest first) with id + hint", async () => {
  const { c } = ctx();
  const withList = { ...c, listSessions: () => [
    { id: "aaa-111", mtime: Date.UTC(2026, 6, 19, 5, 0), hint: "fix the gateway" },
    { id: "bbb-222", mtime: Date.UTC(2026, 6, 19, 4, 0), hint: "" },
  ] };
  const r = await routeCommand({ cmd: "resume", args: [] }, withList);
  expect(r.reply).toContain("`aaa-111`");
  expect(r.reply).toContain("fix the gateway");
  expect(r.reply).toContain("`bbb-222`");
});

test("bare !resume without a session lister falls back to usage", async () => {
  const { c } = ctx();
  const r = await routeCommand({ cmd: "resume", args: [] }, c);
  expect(r.reply).toContain("usage");
});

test("!resume <id> recycles the pane then resumes that session", async () => {
  const { calls, c } = ctx();
  await routeCommand({ cmd: "resume", args: ["xyz-9"] }, c);
  expect(calls).toEqual(["close:discard", "init:xyz-9"]);
});

test("!new <path> resolves the path and re-inits with that cwd", async () => {
  const { calls, c } = ctx();
  const withPath = { ...c, resolvePath: (p: string) => (p.startsWith("~") ? `/home/u${p.slice(1)}` : p.startsWith("/") ? p : null) };
  const r = await routeCommand({ cmd: "new", args: ["~/proj/x"] }, withPath);
  expect(calls).toEqual(["close:discard", "init:fresh"]);
  expect(r.reply).toContain("/home/u/proj/x");
});

test("!new <relative-path> is rejected without touching the session", async () => {
  const { calls, c } = ctx();
  const withPath = { ...c, resolvePath: (p: string) => (p.startsWith("/") ? p : null) };
  const r = await routeCommand({ cmd: "new", args: ["proj/x"] }, withPath);
  expect(calls).toEqual([]);
  expect(r.reply).toContain("cannot use path");
});

test("bare !use lists rooms, marking the current one", async () => {
  const { c } = ctx();
  const withRooms = { ...c, rooms: () => [
    { id: "squad", cwd: "/z2/squad", current: true },
    { id: "meta-harness", cwd: "/z2/meta-harness" },
  ] };
  const r = await routeCommand({ cmd: "use", args: [] }, withRooms);
  expect(r.reply).toContain("▶ `squad`");
  expect(r.reply).toContain("`meta-harness`");
});

test("!use <room> recycles the session into the room's cwd", async () => {
  const { calls, c } = ctx();
  const withRooms = { ...c, rooms: () => [{ id: "meta-harness", cwd: "/z2/meta-harness" }] };
  const r = await routeCommand({ cmd: "use", args: ["meta-harness"] }, withRooms);
  expect(calls).toEqual(["close:discard", "init:fresh"]);
  expect(r.reply).toContain("meta-harness");
});

test("!use <unknown> replies with a hint, session untouched", async () => {
  const { calls, c } = ctx();
  const withRooms = { ...c, rooms: () => [{ id: "squad", cwd: "/z2/squad" }] };
  const r = await routeCommand({ cmd: "use", args: ["nope"] }, withRooms);
  expect(calls).toEqual([]);
  expect(r.reply).toContain("unknown room");
});

test("!screen returns the pane snapshot", async () => {
  const { c } = ctx();
  const r = await routeCommand({ cmd: "screen", args: [] }, c);
  expect(r.reply).toContain("PANE-SNAP");
});

test("!status summarizes repo, session, context usage, and auto-approve", async () => {
  const { c } = ctx();
  const withInfo = { ...c, sessionInfo: async () => ({
    cwd: "/z2/squad", branch: "feat/cc-gateway",
    sessionId: "ab96066f", name: "squad-f1", status: "idle", model: "claude-fable-5",
    paneMode: "accept edits", tmuxSession: "cc_agent_squad_x", contextTokens: 32294, contextWindow: 1_000_000, auto: true,
  }) };
  const r = await routeCommand({ cmd: "status", args: [] }, withInfo);
  expect(r.reply).toContain("`/z2/squad` (feat/cc-gateway)");
  expect(r.reply).toContain("`ab96066f` · squad-f1 · idle");
  expect(r.reply).toContain("model: `claude-fable-5`");
  expect(r.reply).toContain("32.3k/1.0M tokens (3%)");
  expect(r.reply).toContain("mode: accept edits");
  expect(r.reply).toContain("auto-approve: ON");
  expect(r.reply).toContain("tmux attach -t cc_agent_squad_x");
});

test("!status without live info falls back and points at !screen", async () => {
  const { c } = ctx();
  const r = await routeCommand({ cmd: "status", args: [] }, c);
  expect(r.reply).toContain("!screen");
});

test("!keys forwards raw keys to the pane", async () => {
  const { calls, c } = ctx();
  await routeCommand({ cmd: "keys", args: ["Down", "Enter"] }, c);
  expect(calls).toContain("keys:Down,Enter");
});

test("unknown command replies with a hint", async () => {
  const { c } = ctx();
  const r = await routeCommand({ cmd: "frobnicate", args: [] }, c);
  expect(r.reply).toContain("unknown");
});
