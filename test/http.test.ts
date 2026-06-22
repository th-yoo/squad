import { test, expect } from "bun:test";
import { freshDb } from "./helpers.ts";
import { buildApp } from "../src/http.ts";

function makeApp() {
  const db = freshDb();
  const app = buildApp({ db, cfg: { inboxPeek: 20 }, now: () => 1 });
  return { db, app };
}

// raw request helper (identity is NOT a header anymore — it lives in the body/query)
const R = (method: string, path: string, body?: unknown) =>
  new Request("http://x" + path, {
    method, headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

// JSON-RPC mutation helper: identity travels inside params.as (null/blank → omit it).
const rpc = (app: any, as: string | null, method: string, params?: unknown) =>
  app(R("POST", "/rpc", { id: 1, method, params: { ...(params ?? {}), ...(as ? { as } : {}) } }));

// inbox read helper: identity is the ?agent= query param (null → omit it).
const inbox = (app: any, as: string | null) =>
  app(R("GET", "/inbox" + (as ? "?agent=" + encodeURIComponent(as) : "")));

async function register(app: any, id: string) {
  return rpc(app, null, "agent.register", { id, name: id });
}

test("agent.register needs no identity and returns a card", async () => {
  const { app } = makeApp();
  const res = await register(app, "alice");
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.error).toBeUndefined();
  expect(body.result.card.id).toBe("alice");
});

test("room.create then a member joins; send to the room is stored (pure bus)", async () => {
  const { app } = makeApp();
  await register(app, "boss");
  await register(app, "w");
  await rpc(app, "boss", "room.create", { room: "team" });
  await rpc(app, "w", "room.join", { room: "team" });
  const send = await rpc(app, "boss", "msg.send", { room: "team", text: "do it" });
  expect(send.status).toBe(200);
  const sbody = await send.json() as any;
  expect(sbody.error).toBeUndefined();
  expect(sbody.result.content.text).toBe("do it");          // stored message returned
  const ib = await (await inbox(app, "w")).json() as any[];
  expect(ib[0].group).toBe("team"); expect(ib[0].unread).toBe(1);  // w reads it later
});

test("non-member cannot send to a group (error 403)", async () => {
  const { app } = makeApp();
  await register(app, "boss");
  await register(app, "out");
  await rpc(app, "boss", "room.create", { room: "team" });
  const res = await rpc(app, "out", "msg.send", { room: "team", text: "hi" });
  expect(res.status).toBe(200);                              // RPC always HTTP 200
  const body = await res.json() as any;
  expect(body.error.code).toBe(403);
});

test("msg.send requires identity (error 401 without params.as)", async () => {
  const { app } = makeApp();
  await register(app, "boss");
  await rpc(app, "boss", "room.create", { room: "team" });
  const res = await rpc(app, null, "msg.send", { room: "team", text: "hi" });
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.error.code).toBe(401);
});

test("inbox reports unread by group name; cursor.advance validated", async () => {
  const { app } = makeApp();
  await register(app, "boss");
  await register(app, "w");
  await rpc(app, "boss", "room.create", { room: "team" });
  await rpc(app, "w", "room.join", { room: "team" });
  await rpc(app, "boss", "msg.send", { room: "team", text: "hello" }); // seq 1
  const ib = await (await inbox(app, "w")).json() as any[];
  expect(ib[0].group).toBe("team");
  expect(ib[0].unread).toBe(1);
  const phantom = await rpc(app, "w", "cursor.advance", { room: "team", seq: 9 });
  expect((await phantom.json() as any).error.code).toBe(400);          // phantom seq
  const ok = await rpc(app, "w", "cursor.advance", { room: "team", seq: 1 });
  expect((await ok.json() as any).result).toEqual({ ok: true });
});

test("GET /groups lists groups with members", async () => {
  const { app } = makeApp();
  await register(app, "boss");
  await rpc(app, "boss", "room.create", { room: "team" });
  const list = await (await app(R("GET", "/groups"))).json();
  expect(list).toEqual([{ name: "team", members: ["boss"] }]);
});

test("GET /health is open (no identity)", async () => {
  const { app } = makeApp();
  expect((await app(R("GET", "/health"))).status).toBe(200);
});

test("cursor.advance on a nonexistent group returns error 404, not 403", async () => {
  const { app } = makeApp();
  await register(app, "alice");
  const res = await rpc(app, "alice", "cursor.advance", { room: "ghost", seq: 0 });
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.error.code).toBe(404);
  expect(body.error.message).toBe("no such group");
});

test("cursor.advance for an existing group where caller is not a member returns error 403", async () => {
  const { app } = makeApp();
  await register(app, "boss");
  await register(app, "outsider");
  await rpc(app, "boss", "room.create", { room: "team" });
  const res = await rpc(app, "outsider", "cursor.advance", { room: "team", seq: 0 });
  expect((await res.json() as any).error.code).toBe(403);
});

test("agent.rename moves the caller's identity", async () => {
  const { app } = makeApp();
  await register(app, "boss");
  const res = await rpc(app, "boss", "agent.rename", { to: "chief" });
  const body = await res.json() as any;
  expect(body.result).toEqual({ from: "boss", to: "chief" });
  const agents = await (await app(R("GET", "/agents"))).json() as any[];
  expect(agents.map((a) => a.id)).toContain("chief");
});

test("GET /whoami resolves a registered pane, else 404", async () => {
  const { app } = makeApp();
  await register(app, "w");
  await rpc(app, "w", "room.join", { room: "team", pane: "%7" });
  const hit = await app(R("GET", "/whoami?pane=%257"));
  expect((await hit.json() as any).id).toBe("w");
  expect((await app(R("GET", "/whoami?pane=nope"))).status).toBe(404);
});

test("msg.send --to targets only listed recipients; broadcast reaches all", async () => {
  const { app } = makeApp();
  await register(app, "a");
  await register(app, "b");
  await register(app, "c");
  await rpc(app, "a", "room.create", { room: "r" });
  await rpc(app, "a", "member.add", { room: "r", agent: "b" });
  await rpc(app, "a", "member.add", { room: "r", agent: "c" });

  // targeted: only b is a recipient
  const t = await rpc(app, "a", "msg.send", { room: "r", text: "x", to: ["b"] });
  expect((await t.json() as any).error).toBeUndefined();
  const ibB = await (await inbox(app, "b")).json() as any[];
  expect(ibB.find((e) => e.group === "r")?.unread).toBe(1);   // b sees the targeted msg
  const ibC1 = await (await inbox(app, "c")).json() as any[];
  expect(ibC1.find((e) => e.group === "r")).toBeUndefined();  // c is not a recipient

  // broadcast: no `to` → visible to every member except the sender
  const bc = await rpc(app, "a", "msg.send", { room: "r", text: "y" });
  expect((await bc.json() as any).error).toBeUndefined();
  const ibB2 = await (await inbox(app, "b")).json() as any[];
  expect(ibB2.find((e) => e.group === "r")?.unread).toBe(2);  // b: targeted + broadcast
  const ibC2 = await (await inbox(app, "c")).json() as any[];
  expect(ibC2.find((e) => e.group === "r")?.unread).toBe(1);  // c: broadcast only
});

// ---- goose-acp join (ACP handshake over an injected fake `goose serve`) ----
function fakeGooseServe() {
  const methods: string[] = [];
  const fetchImpl = (_url: string, init: any) => {
    if (init?.method === "GET") { // SSE stream carrying the id:2 session/new result
      const sse = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode('data: {"jsonrpc":"2.0","result":{"sessionId":"S1"},"id":2}\n\n')); c.close(); } });
      return Promise.resolve(new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }));
    }
    const body = JSON.parse(init.body); methods.push(body.method);
    if (body.method === "initialize") return Promise.resolve(new Response("{}", { status: 200, headers: { "acp-connection-id": "C1" } }));
    if (body.method === "session/new") return Promise.resolve(new Response(null, { status: 202 }));  // async; result via SSE
    if (body.method === "session/prompt") return Promise.resolve(new Response(null, { status: 202 }));
    return Promise.resolve(new Response("{}", { status: 500 }));
  };
  return { fetchImpl, methods };
}

test("room.join kind=goose-acp handshakes goose serve, seats the member, sends onboarding", async () => {
  const db = freshDb();
  const { fetchImpl, methods } = fakeGooseServe();
  const app = buildApp({ db, cfg: { inboxPeek: 20 }, now: () => 1, fetchImpl });
  const res = await rpc(app, "gb", "room.join", { room: "r1", kind: "goose-acp", endpoint: "http://127.0.0.1:3284", cwd: "/work" });
  const body = await res.json() as any;
  expect(body.error).toBeUndefined();
  expect(body.result).toMatchObject({ joined: "r1", kind: "goose-acp", sessionId: "S1" });
  expect(methods).toEqual(["initialize", "session/new", "session/prompt"]); // handshake + onboarding prelude
  const members = await (await app(R("GET", "/groups/r1/members"))).json() as any[];
  const gb = members.find((m) => m.agentId === "gb");
  expect(gb).toMatchObject({ kind: "goose-acp", endpoint: "http://127.0.0.1:3284", connId: "C1", sessionId: "S1", pane: null });
});

test("room.join kind=goose-acp → 503 when goose serve is unreachable", async () => {
  const db = freshDb();
  const fetchImpl = () => Promise.reject(new Error("ECONNREFUSED"));
  const app = buildApp({ db, cfg: { inboxPeek: 20 }, now: () => 1, fetchImpl });
  const res = await rpc(app, "gb", "room.join", { room: "r1", kind: "goose-acp", endpoint: "http://127.0.0.1:3284" });
  const body = await res.json() as any;
  expect(body.error.code).toBe(503);
  expect(body.error.message).toContain("not reachable");
});

test("room.join kind=goose-acp without endpoint → 400", async () => {
  const { app } = makeApp();
  const res = await rpc(app, "gb", "room.join", { room: "r1", kind: "goose-acp" });
  expect((await res.json() as any).error.code).toBe(400);
});
