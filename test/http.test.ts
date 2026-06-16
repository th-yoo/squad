import { test, expect } from "bun:test";
import { freshDb, FakeSpawnWorker, TestClock } from "./helpers.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import { Sse } from "../src/sse.ts";
import { buildApp } from "../src/http.ts";

const ADMIN = "ADMIN_SECRET";
function makeApp() {
  const db = freshDb();
  const cfg = {
    adminToken: ADMIN, turnBudget: 20, inboxPeek: 20,
    workdirRoot: "/work", allowedTools: ["Read"], envDenylist: ["PATH"],
    maxConcurrentSlaves: 4, spawnRetries: 2, spawnTimeoutMs: 1000, pokeFallbackMs: 30000,
    claudeBin: "claude", serverUrl: "http://x",
  };
  const worker = new FakeSpawnWorker();
  const sse = new Sse();
  const orch = new Orchestrator(db, cfg as any, worker, new TestClock());
  const app = buildApp({ db, cfg: cfg as any, orchestrator: orch, sse, now: () => 1 });
  return { db, app, worker, orch, sse };
}
const J = (method: string, path: string, token: string | null, body?: unknown) =>
  new Request("http://x" + path, {
    method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function registerAgent(app: any, id: string, autoSpawn = true) {
  const res = await app(J("POST", "/agents", ADMIN, { id, name: id, spawn: { mode: "resumable", cwd: `/work/${id}` }, autoSpawn }));
  return (await res.json()).token as string;
}

test("admin-only routes reject agent tokens", async () => {
  const { app } = makeApp();
  const tok = await registerAgent(app, "w");
  const res = await app(J("POST", "/channels", tok, { name: "r", members: ["w"] }));
  expect(res.status).toBe(403);
});

test("send by a member appends and spawns a cold autoSpawn recipient", async () => {
  const { app, worker, orch } = makeApp();
  const bossTok = await registerAgent(app, "boss", false);
  await registerAgent(app, "w", true);
  const room = await (await app(J("POST", "/channels", ADMIN, { name: "r", members: ["boss", "w"] }))).json();
  const send = await app(J("POST", `/channels/${room.id}/messages`, bossTok, { id: "m1", text: "do it" }));
  expect(send.status).toBe(200);
  await orch.idle();
  expect(worker.calls.map((c) => c.agentId)).toEqual(["w"]); // cold autoSpawn → spawned; boss not
});

test("send is idempotent on body.id", async () => {
  const { app } = makeApp();
  const bossTok = await registerAgent(app, "boss", false);
  const room = await (await app(J("POST", "/channels", ADMIN, { name: "r", members: ["boss"] }))).json();
  const a = await (await app(J("POST", `/channels/${room.id}/messages`, bossTok, { id: "m1", text: "x" }))).json();
  const b = await (await app(J("POST", `/channels/${room.id}/messages`, bossTok, { id: "m1", text: "x" }))).json();
  expect(b.seq).toBe(a.seq);
});

test("non-member cannot read a channel (403)", async () => {
  const { app } = makeApp();
  const outsider = await registerAgent(app, "out", false);
  const room = await (await app(J("POST", "/channels", ADMIN, { name: "r", members: [] }))).json();
  const res = await app(J("GET", `/channels/${room.id}/messages?since=0`, outsider));
  expect(res.status).toBe(403);
});

test("cursor advance rejects rollback and phantom; accepts valid", async () => {
  const { app } = makeApp();
  const bossTok = await registerAgent(app, "boss", false);
  const wTok = await registerAgent(app, "w", false);
  const room = await (await app(J("POST", "/channels", ADMIN, { name: "r", members: ["boss", "w"] }))).json();
  await app(J("POST", `/channels/${room.id}/messages`, bossTok, { id: "m1", text: "x" })); // seq 1
  expect((await app(J("POST", "/cursors", wTok, { channelId: room.id, lastSeq: 5 }))).status).toBe(400); // phantom
  expect((await app(J("POST", "/cursors", wTok, { channelId: room.id, lastSeq: 1 }))).status).toBe(200);
  expect((await app(J("POST", "/cursors", wTok, { channelId: room.id, lastSeq: 0 }))).status).toBe(400); // rollback
});

test("GET /agents with an agent token hides internals", async () => {
  const { app } = makeApp();
  const tok = await registerAgent(app, "w");
  const list = await (await app(J("GET", "/agents", tok))).json();
  expect(list[0]).toEqual({ id: "w", name: "w", description: null, capabilities: [] });
});

test("GET /health is open", async () => {
  const { app } = makeApp();
  expect((await app(J("GET", "/health", null))).status).toBe(200);
});
