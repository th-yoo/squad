import { test, expect } from "bun:test";
import { homeFrom, ensureServer, type Home, type EnsureDeps } from "../src/serverLifecycle.ts";

const home = (): Home => homeFrom({ HOME: "/home/u" });

test("homeFrom resolves files under ~/.squad", () => {
  const h = home();
  expect(h.dir).toBe("/home/u/.squad");
  expect(h.portFile).toBe("/home/u/.squad/server.port");
  expect(h.pidFile).toBe("/home/u/.squad/server.pid");
  expect(h.port).toBe(4319);
});

test("ensureServer returns immediately if the daemon is already healthy (no start)", async () => {
  let started = 0;
  const deps: EnsureDeps = { probe: async () => true, start: () => { started++; }, waitMs: 100, sleep: async () => {} };
  const url = await ensureServer(home(), deps);
  expect(url).toBe("http://127.0.0.1:4319");
  expect(started).toBe(0);
});

test("ensureServer starts the daemon and waits until healthy", async () => {
  let started = 0; let probes = 0;
  const deps: EnsureDeps = {
    probe: async () => { probes++; return probes > 2; },   // unhealthy twice, then up
    start: () => { started++; },
    waitMs: 1000, sleep: async () => {},
  };
  const url = await ensureServer(home(), deps);
  expect(started).toBe(1);
  expect(url).toBe("http://127.0.0.1:4319");
});

test("ensureServer throws if the daemon never becomes healthy within waitMs", async () => {
  const deps: EnsureDeps = { probe: async () => false, start: () => {}, waitMs: 30, sleep: async () => {} };
  await expect(ensureServer(home(), deps)).rejects.toThrow(/did not become healthy/);
});
