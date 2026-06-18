import { test, expect } from "bun:test";
import { freshDb, FakeSpawnWorker, TestClock } from "./helpers.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import { Sse } from "../src/sse.ts";
import { buildApp } from "../src/http.ts";

function harness() {
  const db = freshDb();
  const cfg = { turnBudget: 20, inboxPeek: 20, workdirRoot: "/", allowedTools: ["Read"], envDenylist: ["PATH"], maxConcurrentSlaves: 4, spawnRetries: 2, spawnTimeoutMs: 1000, pokeFallbackMs: 30000, claudeBin: "claude", serverUrl: "http://x", permissionMode: "" };
  const orch = new Orchestrator(db, cfg as any, new FakeSpawnWorker(), new TestClock());
  const app = buildApp({ db, cfg: cfg as any, orchestrator: orch, sse: new Sse(), now: () => 1 });
  const req = (method: string, path: string, as: string, body?: unknown) =>
    app(new Request("http://x" + path, { method, headers: { "X-Squad-Agent": as, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
  const reg = (id: string) => req("POST", "/agents", id, { id, name: id, spawn: { mode: "resumable", cwd: "/" }, autoSpawn: false });
  const channelId = () => db.query<{ id: string }, [string]>("SELECT id FROM channels WHERE group_name=?").get("team")!.id;
  const exists = (tbl: string, col: string, id: string) => !!(db.query(`SELECT 1 x FROM ${tbl} WHERE ${col}=?`) as any).get(id);
  return { db, req, reg, channelId, exists };
}

// room "team": boss (master+member), w1, w2; one message.
async function seed(h: ReturnType<typeof harness>) {
  await h.reg("boss"); await h.reg("w1"); await h.reg("w2");
  await h.req("POST", "/groups", "boss", { name: "team", master: true });
  await h.req("POST", "/groups/team/join", "w1");
  await h.req("POST", "/groups/team/join", "w2");
  await h.req("POST", "/groups/team/messages", "boss", { id: "m1", text: "order" });
}

test("GET /groups/:room → master, members, message count", async () => {
  const h = harness(); await seed(h);
  const g: any = await (await h.req("GET", "/groups/team", "boss")).json();
  expect(g.name).toBe("team");
  expect(g.masterId).toBe("boss");
  expect(g.members.sort()).toEqual(["boss", "w1", "w2"]);
  expect(g.messageCount).toBe(1);
});

test("GET /groups/:room/members → recipient infos", async () => {
  const h = harness(); await seed(h);
  const ms: any = await (await h.req("GET", "/groups/team/members", "boss")).json();
  expect(ms.map((m: any) => m.agentId).sort()).toEqual(["boss", "w1", "w2"]);
});

test("POST /groups/:room/master seats a different member as master", async () => {
  const h = harness(); await seed(h);
  await h.req("POST", "/groups/team/master", "boss", { master: "w1" });
  const g: any = await (await h.req("GET", "/groups/team", "boss")).json();
  expect(g.masterId).toBe("w1");
});

test("DELETE member removes its rows and demotes master to null", async () => {
  const h = harness(); await seed(h);
  const cid = h.channelId();
  const r = await h.req("DELETE", "/groups/team/members/boss", "w1"); // remove the master, by another member
  expect(r.status).toBe(200);
  expect(h.exists("memberships", "agent_id", "boss")).toBe(false);
  expect(h.exists("cursors", "agent_id", "boss")).toBe(false);
  const g: any = await (await h.req("GET", "/groups/team", "w1")).json();
  expect(g.masterId).toBeNull();
  expect(g.members.sort()).toEqual(["w1", "w2"]);
  expect(cid).toBeDefined();
});

test("DELETE /groups/:room cascades every channel table and returns members", async () => {
  const h = harness(); await seed(h);
  const cid = h.channelId();
  const r: any = await (await h.req("DELETE", "/groups/team", "boss")).json();
  expect(r.deleted).toBe("team");
  expect(r.members.sort()).toEqual(["boss", "w1", "w2"]);
  for (const [tbl, col] of [["channels", "id"], ["memberships", "channel_id"], ["messages", "channel_id"], ["cursors", "channel_id"], ["delivered", "channel_id"]] as const) {
    expect(h.exists(tbl, col, cid)).toBe(false);
  }
  expect(await (await h.req("GET", "/groups", "boss")).json()).toEqual([]);
});

test("delete/remove require room membership (403 for a non-member)", async () => {
  const h = harness(); await seed(h);
  await h.reg("stranger");
  expect((await h.req("DELETE", "/groups/team", "stranger")).status).toBe(403);
  expect((await h.req("DELETE", "/groups/team/members/w1", "stranger")).status).toBe(403);
});
