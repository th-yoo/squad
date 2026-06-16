import { test, expect } from "bun:test";
import { plan } from "../src/router.ts";
import type { RecipientInfo } from "../src/channels.ts";

const r = (agentId: string, autoSpawn: boolean, spawnDisabled = false): RecipientInfo => ({ agentId, autoSpawn, spawnDisabled });

test("warm autoSpawn agent → poke (not spawn)", () => {
  const p = plan([r("a", true)], new Set(["a"]), "sender");
  expect(p).toEqual({ pokes: ["a"], spawns: [] });
});

test("cold autoSpawn agent → spawn", () => {
  const p = plan([r("a", true)], new Set(), "sender");
  expect(p).toEqual({ pokes: [], spawns: ["a"] });
});

test("warm non-autoSpawn (master) → poke, never spawn", () => {
  const p = plan([r("master", false)], new Set(["master"]), "sender");
  expect(p).toEqual({ pokes: ["master"], spawns: [] });
});

test("cold non-autoSpawn → neither poke nor spawn", () => {
  const p = plan([r("master", false)], new Set(), "sender");
  expect(p).toEqual({ pokes: [], spawns: [] });
});

test("cold autoSpawn but spawn_disabled → no spawn", () => {
  const p = plan([r("a", true, true)], new Set(), "sender");
  expect(p).toEqual({ pokes: [], spawns: [] });
});
