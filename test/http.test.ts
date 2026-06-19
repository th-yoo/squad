import { test, expect } from "bun:test";
import { freshDb } from "./helpers.ts";
import { buildApp } from "../src/http.ts";

function makeApp() {
  const db = freshDb();
  const app = buildApp({ db, cfg: { inboxPeek: 20 }, now: () => 1 });
  return { db, app };
}

// req helper: identity via X-Squad-Agent header
const R = (method: string, path: string, as: string | null, body?: unknown) =>
  new Request("http://x" + path, {
    method, headers: { ...(as ? { "X-Squad-Agent": as } : {}), "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

// JSON-RPC mutation helper.
const rpc = (app: any, as: string | null, method: string, params?: unknown) =>
  app(R("POST", "/rpc", as, { id: 1, method, params: params ?? {} }));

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
  const ib = await (await app(R("GET", "/inbox", "w"))).json() as any[];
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

test("msg.send requires identity header (error 401 without it)", async () => {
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
  const ib = await (await app(R("GET", "/inbox", "w"))).json() as any[];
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
  const list = await (await app(R("GET", "/groups", null))).json();
  expect(list).toEqual([{ name: "team", members: ["boss"] }]);
});

test("GET /health is open (no identity)", async () => {
  const { app } = makeApp();
  expect((await app(R("GET", "/health", null))).status).toBe(200);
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
  const agents = await (await app(R("GET", "/agents", null))).json() as any[];
  expect(agents.map((a) => a.id)).toContain("chief");
});

test("GET /whoami resolves a registered pane, else 404", async () => {
  const { app } = makeApp();
  await register(app, "w");
  await rpc(app, "w", "room.join", { room: "team", pane: "%7" });
  const hit = await app(R("GET", "/whoami?pane=%257", null));
  expect((await hit.json() as any).id).toBe("w");
  expect((await app(R("GET", "/whoami?pane=nope", null))).status).toBe(404);
});
