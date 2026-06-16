import { test, expect } from "bun:test";
import { freshDb, FakeSpawnWorker, TestClock } from "./helpers.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import { Sse } from "../src/sse.ts";
import { buildApp } from "../src/http.ts";

function makeApp() {
  const db = freshDb();
  const cfg = {
    turnBudget: 20, inboxPeek: 20, workdirRoot: "/work",
    allowedTools: ["Read"], envDenylist: ["PATH"],
    maxConcurrentSlaves: 4, spawnRetries: 2, spawnTimeoutMs: 1000, pokeFallbackMs: 30000,
    claudeBin: "claude", serverUrl: "http://x", permissionMode: "",
  };
  const worker = new FakeSpawnWorker();
  const sse = new Sse();
  const orch = new Orchestrator(db, cfg as any, worker, new TestClock());
  const app = buildApp({ db, cfg: cfg as any, orchestrator: orch, sse, now: () => 1 });
  return { db, app, worker, orch };
}
// req helper: identity via X-Squad-Agent header
const R = (method: string, path: string, as: string | null, body?: unknown) =>
  new Request("http://x" + path, {
    method, headers: { ...(as ? { "X-Squad-Agent": as } : {}), "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function register(app: any, id: string, autoSpawn = true) {
  return app(R("POST", "/agents", id, { id, name: id, spawn: { mode: "resumable", cwd: `/work/${id}` }, autoSpawn }));
}

test("open registration needs no token", async () => {
  const { app } = makeApp();
  expect((await register(app, "alice")).status).toBe(200);
});

test("create group (as master) then a slave joins; send wakes the cold slave", async () => {
  const { app, worker, orch } = makeApp();
  await register(app, "boss", false);
  await register(app, "w", true);
  await app(R("POST", "/groups", "boss", { name: "team", master: true }));
  await app(R("POST", "/groups/team/join", "w"));
  const send = await app(R("POST", "/groups/team/messages", "boss", { id: "m1", text: "do it" }));
  expect(send.status).toBe(200);
  await orch.idle();
  expect(worker.calls.map((c) => c.agentId)).toEqual(["w"]); // cold autoSpawn slave spawned; boss not
});

test("non-member cannot send to a group (403)", async () => {
  const { app } = makeApp();
  await register(app, "boss", false);
  await register(app, "out", false);
  await app(R("POST", "/groups", "boss", { name: "team", master: true }));
  expect((await app(R("POST", "/groups/team/messages", "out", { id: "x", text: "hi" }))).status).toBe(403);
});

test("send requires identity header (401 without it)", async () => {
  const { app } = makeApp();
  await register(app, "boss", false);
  await app(R("POST", "/groups", "boss", { name: "team", master: true }));
  expect((await app(R("POST", "/groups/team/messages", null, { id: "x", text: "hi" }))).status).toBe(401);
});

test("inbox reports unread by group name; cursor advance validated", async () => {
  const { app } = makeApp();
  await register(app, "boss", false);
  await register(app, "w", false);
  await app(R("POST", "/groups", "boss", { name: "team", master: true }));
  await app(R("POST", "/groups/team/join", "w"));
  await app(R("POST", "/groups/team/messages", "boss", { id: "m1", text: "hello" })); // seq 1
  const ib = await (await app(R("GET", "/inbox", "w"))).json();
  expect(ib[0].group).toBe("team");
  expect(ib[0].unread).toBe(1);
  expect((await app(R("POST", "/cursors", "w", { group: "team", lastSeq: 9 }))).status).toBe(400); // phantom
  expect((await app(R("POST", "/cursors", "w", { group: "team", lastSeq: 1 }))).status).toBe(200);
});

test("GET /groups lists groups with members + master", async () => {
  const { app } = makeApp();
  await register(app, "boss", false);
  await app(R("POST", "/groups", "boss", { name: "team", master: true }));
  const list = await (await app(R("GET", "/groups", "boss"))).json();
  expect(list).toEqual([{ name: "team", masterId: "boss", members: ["boss"] }]);
});

test("GET /health is open (no identity)", async () => {
  const { app } = makeApp();
  expect((await app(R("GET", "/health", null))).status).toBe(200);
});

test("POST /cursors with nonexistent group returns 404, not 403", async () => {
  const { app } = makeApp();
  await register(app, "alice");
  const res = await app(R("POST", "/cursors", "alice", { group: "ghost", lastSeq: 0 }));
  expect(res.status).toBe(404);
  const body = await res.json() as any;
  expect(body.error).toBe("no such group");
});

test("POST /cursors for existing group where caller is not a member returns 403", async () => {
  const { app } = makeApp();
  await register(app, "boss", false);
  await register(app, "outsider");
  await app(R("POST", "/groups", "boss", { name: "team", master: true }));
  const res = await app(R("POST", "/cursors", "outsider", { group: "team", lastSeq: 0 }));
  expect(res.status).toBe(403);
});
