import { test, expect } from "bun:test";
import { Sse } from "../src/sse.ts";

function fakeSink() { const out: string[] = []; return { out, write: (e: string) => out.push(e) }; }

test("subscribe makes an agent warm; unsubscribe makes it cold", () => {
  const sse = new Sse();
  const s = fakeSink();
  const off = sse.subscribe("a", s);
  expect(sse.warmAgents().has("a")).toBe(true);
  off();
  expect(sse.warmAgents().has("a")).toBe(false);
});

test("poke fans out to all of an agent's connections", () => {
  const sse = new Sse();
  const s1 = fakeSink(); const s2 = fakeSink();
  sse.subscribe("a", s1); sse.subscribe("a", s2);
  sse.poke("a", { channelId: "c", seq: 3 });
  expect(s1.out.length).toBe(1);
  expect(s2.out.length).toBe(1);
  expect(s1.out[0]!).toContain("data:");
  expect(s1.out[0]!).toContain('"channelId":"c"');
});

test("poke to an agent with no connections is a no-op", () => {
  const sse = new Sse();
  expect(() => sse.poke("nobody", { x: 1 })).not.toThrow();
});

test("parkWaiter makes an agent warm; resolveWaiter fires once and clears", () => {
  const sse = new Sse();
  let got: any = null;
  expect(sse.parkWaiter("p1", (p) => { got = p; })).toBe(true);
  expect(sse.isWarm("p1")).toBe(true);
  expect(sse.warmAgents().has("p1")).toBe(true);
  expect(sse.resolveWaiter("p1", { channelId: "group_team" })).toBe(true);
  expect(got).toEqual({ channelId: "group_team" });
  expect(sse.isWarm("p1")).toBe(false);                       // cleared after resolve
  expect(sse.resolveWaiter("p1", { channelId: "x" })).toBe(false); // none left
});

test("second parkWaiter for same agent is rejected; dropWaiter clears", () => {
  const sse = new Sse();
  expect(sse.parkWaiter("p1", () => {})).toBe(true);
  expect(sse.parkWaiter("p1", () => {})).toBe(false);         // already parked
  sse.dropWaiter("p1");
  expect(sse.isWarm("p1")).toBe(false);
});

test("warmAgents unions sink-subscribers and parked waiters", () => {
  const sse = new Sse();
  sse.subscribe("a", { write: () => {} });
  sse.parkWaiter("b", () => {});
  expect(sse.warmAgents()).toEqual(new Set(["a", "b"]));
});
