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
