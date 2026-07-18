import { test, expect } from "bun:test";
import { parseState, serializeState, type GatewayState } from "../../src/gateway/state.ts";

test("round-trips a state (bindings + lastSession)", () => {
  const s: GatewayState = {
    bindings: { s1: { channel: "cc-x", transcriptPath: "/t.jsonl", offset: 42, toolLines: ["⚡ Bash: x"], toolMsgTs: "123.45" } },
    lastSession: { proj: "s1" },
    autoApprove: { "cc-x": true },
    dmThreads: { "D1:1.2": { imChannel: "D1", threadTs: "1.2", room: "proj" } },
  };
  expect(parseState(serializeState(s))).toEqual(s);
});

test("missing or corrupt raw → fresh empty state", () => {
  expect(parseState(null)).toEqual({ bindings: {}, lastSession: {}, autoApprove: {}, dmThreads: {} });
  expect(parseState("{oops")).toEqual({ bindings: {}, lastSession: {}, autoApprove: {}, dmThreads: {} });
  expect(parseState('{"bindings": "not an object"}')).toEqual({ bindings: {}, lastSession: {}, autoApprove: {}, dmThreads: {} });
});

test("bindings with missing fields are dropped rather than half-loaded", () => {
  expect(parseState('{"bindings":{"s1":{"channel":"c"}}}')).toEqual({ bindings: {}, lastSession: {}, autoApprove: {}, dmThreads: {} });
});

test("mixed salvage: valid binding survives, invalid sibling is dropped; lastSession kept", () => {
  const good = { channel: "cc-x", transcriptPath: "/t.jsonl", offset: 7, toolLines: [], toolMsgTs: null };
  const raw = JSON.stringify({ bindings: { ok: good, broken: { channel: "c" } }, lastSession: { proj: "ok" } });
  expect(parseState(raw)).toEqual({ bindings: { ok: good }, lastSession: { proj: "ok" }, autoApprove: {}, dmThreads: {} });
});

test("array-shaped bindings container → fresh empty state", () => {
  expect(parseState('{"bindings":[1,2]}')).toEqual({ bindings: {}, lastSession: {}, autoApprove: {}, dmThreads: {} });
});
