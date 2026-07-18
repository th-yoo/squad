import { test, expect } from "bun:test";
import { parseState, serializeState, type GatewayState } from "../../src/gateway/state.ts";

test("round-trips a state", () => {
  const s: GatewayState = { bindings: { s1: { channel: "cc-x", transcriptPath: "/t.jsonl", offset: 42, toolLines: ["⚡ Bash: x"], toolMsgTs: "123.45" } } };
  expect(parseState(serializeState(s))).toEqual(s);
});

test("missing or corrupt raw → fresh empty state", () => {
  expect(parseState(null)).toEqual({ bindings: {} });
  expect(parseState("{oops")).toEqual({ bindings: {} });
  expect(parseState('{"bindings": "not an object"}')).toEqual({ bindings: {} });
});

test("bindings with missing fields are dropped rather than half-loaded", () => {
  expect(parseState('{"bindings":{"s1":{"channel":"c"}}}')).toEqual({ bindings: {} });
});

test("mixed salvage: valid binding survives, invalid sibling is dropped", () => {
  const good = { channel: "cc-x", transcriptPath: "/t.jsonl", offset: 7, toolLines: [], toolMsgTs: null };
  const raw = JSON.stringify({ bindings: { ok: good, broken: { channel: "c" } } });
  expect(parseState(raw)).toEqual({ bindings: { ok: good } });
});

test("array-shaped bindings container → fresh empty state", () => {
  expect(parseState('{"bindings":[1,2]}')).toEqual({ bindings: {} });
});
