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

test("!status returns the pane snapshot", async () => {
  const { c } = ctx();
  const r = await routeCommand({ cmd: "status", args: [] }, c);
  expect(r.reply).toContain("PANE-SNAP");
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
