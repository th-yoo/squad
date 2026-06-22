import { test, expect } from "bun:test";
import { freshDb } from "./helpers.ts";
import * as groups from "../src/groups.ts";
import * as ch from "../src/channels.ts";
import { registerAgent, getDelivered, setDelivered } from "../src/registry.ts";
import { appendMessage } from "../src/messages.ts";
import { deliverRoom, type MkInjector } from "../src/deliver.ts";
import { acpDeliverMember, acpPrompt, acpHandshake, _resetInFlightAcp, type FetchLike } from "../src/acp.ts";

// seat a goose-acp member "gb" (endpoint+handshake ids) + a sender "s" in room "r".
function setup() {
  _resetInFlightAcp();
  const db = freshDb();
  const g = groups.createGroup(db, "r");
  for (const id of ["s", "gb"]) { registerAgent(db, { id, name: id }); ch.addMember(db, g.channelId, id, false); }
  ch.setMembershipAcp(db, g.channelId, "gb", "http://x", "conn", "sess");
  return { db, channelId: g.channelId };
}
const say = (db: any, channelId: string, senderId: string, text = "hi", to?: string[]) =>
  appendMessage(db, { id: crypto.randomUUID(), channelId, senderId, role: "agent", kind: "text", content: { text }, to, ts: Date.now() });
const gb = (db: any, channelId: string) => ch.recipientInfos(db, channelId, "").find((m) => m.agentId === "gb")!;
function okFetch() {
  const calls: { url: string; init: any }[] = [];
  const fn: FetchLike = (url, init) => { calls.push({ url, init }); return Promise.resolve(new Response(JSON.stringify({ result: { stopReason: "endTurn" } }), { status: 200 })); };
  return { fn, calls };
}

test("acpDeliverMember: a 2xx session/prompt advances the watermark and carries the ACP headers", async () => {
  const { db, channelId } = setup();
  const m1 = say(db, channelId, "s", "hello goose");
  const { fn, calls } = okFetch();
  await acpDeliverMember(db, channelId, gb(db, channelId), ch.maxSeq(db, channelId), "r", fn);
  expect(calls.length).toBe(1);
  expect(calls[0]!.url).toBe("http://x/acp");
  const body = JSON.parse(calls[0]!.init.body);
  expect(body.method).toBe("session/prompt");
  expect(body.params.sessionId).toBe("sess");
  expect(body.params.prompt[0].text).toContain("hello goose");
  expect(calls[0]!.init.headers["Acp-Connection-Id"]).toBe("conn");
  expect(calls[0]!.init.headers["Acp-Session-Id"]).toBe("sess");
  expect(getDelivered(db, channelId, "gb")).toBe(m1.seq);
});

test("acpDeliverMember: a non-2xx marks the member offline and does NOT advance the watermark", async () => {
  const { db, channelId } = setup();
  say(db, channelId, "s", "x");
  const badFetch: FetchLike = () => Promise.resolve(new Response("nope", { status: 500 }));
  await acpDeliverMember(db, channelId, gb(db, channelId), ch.maxSeq(db, channelId), "r", badFetch);
  expect(getDelivered(db, channelId, "gb")).toBe(0);              // un-advanced → flush retries after re-join
  expect(gb(db, channelId).status).toBe("offline");
});

test("acpDeliverMember: a network failure marks offline (no throw escapes)", async () => {
  const { db, channelId } = setup();
  say(db, channelId, "s", "x");
  const failFetch: FetchLike = () => Promise.reject(new Error("ECONNREFUSED"));
  await acpDeliverMember(db, channelId, gb(db, channelId), ch.maxSeq(db, channelId), "r", failFetch);
  expect(gb(db, channelId).status).toBe("offline");
  expect(getDelivered(db, channelId, "gb")).toBe(0);
});

test("acpDeliverMember: in-flight guard prevents a concurrent double-fire", async () => {
  const { db, channelId } = setup();
  say(db, channelId, "s", "x");
  let release!: () => void;
  const pending = new Promise<void>((r) => { release = r; });
  let n = 0;
  const slow: FetchLike = () => { n++; return pending.then(() => new Response("{}", { status: 200 })); };
  const m = gb(db, channelId); const top = ch.maxSeq(db, channelId);
  const p1 = acpDeliverMember(db, channelId, m, top, "r", slow); // holds the in-flight key
  const p2 = acpDeliverMember(db, channelId, m, top, "r", slow); // pending → skipped
  expect(p2).toBeUndefined();
  release();
  await p1;
  expect(n).toBe(1); // exactly one POST despite two calls
});

test("acpDeliverMember: caught-up member makes no call", async () => {
  const { db, channelId } = setup();
  const m1 = say(db, channelId, "s", "x");
  setDelivered(db, channelId, "gb", m1.seq);
  const { fn, calls } = okFetch();
  const r = acpDeliverMember(db, channelId, gb(db, channelId), ch.maxSeq(db, channelId), "r", fn);
  expect(r).toBeUndefined();
  expect(calls.length).toBe(0);
});

test("acpDeliverMember: a message addressed elsewhere (--to) advances the watermark with no call", async () => {
  const { db, channelId } = setup();
  registerAgent(db, { id: "x", name: "x" }); ch.addMember(db, channelId, "x", false);
  const m1 = say(db, channelId, "s", "for-x", ["x"]);
  const { fn, calls } = okFetch();
  const r = acpDeliverMember(db, channelId, gb(db, channelId), ch.maxSeq(db, channelId), "r", fn);
  expect(r).toBeUndefined();
  expect(calls.length).toBe(0);
  expect(getDelivered(db, channelId, "gb")).toBe(m1.seq); // caught up without a push
});

test("deliverRoom routes goose-acp to the ACP fetch path and claude to mk", () => {
  const { db, channelId } = setup();
  registerAgent(db, { id: "cc", name: "cc" }); ch.addMember(db, channelId, "cc", false);
  ch.setMembershipPane(db, channelId, "cc", "%2", null); // a claude pane member alongside the goose-acp one
  say(db, channelId, "s", "ping");
  const paneSends: string[] = [];
  const mk: MkInjector = (_s, pane) => ({ inject() { paneSends.push(pane); }, ready() { return true; }, busy() { return false; }, alive() { return true; } });
  const { fn, calls } = okFetch();
  deliverRoom(db, channelId, "s", mk, () => Date.now(), fn);
  expect(paneSends).toContain("%2");        // claude member via mk (send-keys)
  expect(calls.length).toBe(1);             // goose-acp member via ACP fetch (fired synchronously)
  expect(calls[0]!.url).toBe("http://x/acp");
});

test("acpHandshake: initialize→conn header; session/new (202) → sessionId read off the SSE stream", async () => {
  const seen: string[] = [];
  const fake: FetchLike = (_url, init: any) => {
    if (init?.method === "GET") { // SSE: carries the id:2 (session/new) response
      const sse = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode('data: {"jsonrpc":"2.0","result":{"sessionId":"s1"},"id":2}\n\n')); c.close(); } });
      return Promise.resolve(new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }));
    }
    const body = JSON.parse(init.body); seen.push(body.method);
    if (body.method === "initialize") return Promise.resolve(new Response("{}", { status: 200, headers: { "acp-connection-id": "c1" } }));
    if (body.method === "session/new") {
      expect(body.params.cwd).toBe("/tmp/work");
      expect(body.params.mcpServers).toEqual([]);              // REQUIRED by goose serve
      expect(body.params.meta.enabledExtensions[0].name).toBe("developer");
      expect(init.headers["Acp-Connection-Id"]).toBe("c1");
      return Promise.resolve(new Response(null, { status: 202 })); // async; result comes over SSE
    }
    return Promise.resolve(new Response("{}", { status: 500 }));
  };
  expect(await acpHandshake("http://x", "/tmp/work", fake)).toEqual({ connId: "c1", sessionId: "s1" });
  expect(seen).toEqual(["initialize", "session/new"]); // GET (SSE) is not a JSON-RPC POST
});

test("acpHandshake: returns null when goose serve is unreachable", async () => {
  const fail: FetchLike = () => Promise.reject(new Error("ECONNREFUSED"));
  expect(await acpHandshake("http://x", "/tmp", fail)).toBeNull();
});

test("acpPrompt: returns false on non-2xx", async () => {
  const bad: FetchLike = () => Promise.resolve(new Response("x", { status: 503 }));
  expect(await acpPrompt("http://x", "c", "s", "hi", bad)).toBe(false);
});
