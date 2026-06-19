import { test, expect } from "bun:test";
import { freshDb } from "./helpers.ts";
import { buildApp } from "../src/http.ts";

function harness() {
  const db = freshDb();
  const app = buildApp({ db, cfg: { inboxPeek: 20 }, now: () => 1 });
  // GET reads need no identity; `as` is accepted for call-site readability but unused.
  const req = (method: string, path: string, _as: string, body?: unknown) =>
    app(new Request("http://x" + path, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
  // JSON-RPC mutation helper (identity goes inside params.as).
  const rpc = (as: string, method: string, params?: Record<string, unknown>) =>
    app(new Request("http://x/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: 1, method, params: { as, ...(params ?? {}) } }),
    }));
  const reg = (id: string) =>
    app(new Request("http://x/rpc", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: 1, method: "agent.register", params: { id, name: id } }),
    }));
  const channelId = () => db.query<{ id: string }, [string]>("SELECT id FROM channels WHERE group_name=?").get("team")!.id;
  const exists = (tbl: string, col: string, id: string) => !!(db.query(`SELECT 1 x FROM ${tbl} WHERE ${col}=?`) as any).get(id);
  const result = async (res: Response) => (await res.json() as any).result;
  return { db, req, rpc, reg, channelId, exists, result };
}

// room "team": boss (creator+member), w1, w2; one message.
async function seed(h: ReturnType<typeof harness>) {
  await h.reg("boss"); await h.reg("w1"); await h.reg("w2");
  await h.rpc("boss", "room.create", { room: "team" });
  await h.rpc("w1", "room.join", { room: "team" });
  await h.rpc("w2", "room.join", { room: "team" });
  await h.rpc("boss", "msg.send", { room: "team", text: "order" });
}

test("GET /groups/:room → name, members, message count", async () => {
  const h = harness(); await seed(h);
  const g: any = await (await h.req("GET", "/groups/team", "boss")).json();
  expect(g.name).toBe("team");
  expect(g.members.sort()).toEqual(["boss", "w1", "w2"]);
  expect(g.messageCount).toBe(1);
});

test("GET /groups/:room/members → recipient infos", async () => {
  const h = harness(); await seed(h);
  const ms: any = await (await h.req("GET", "/groups/team/members", "boss")).json();
  expect(ms.map((m: any) => m.agentId).sort()).toEqual(["boss", "w1", "w2"]);
});

test("GET /groups/:room/messages round-trips the stored message", async () => {
  const h = harness(); await seed(h);
  const msgs: any = await (await h.req("GET", "/groups/team/messages?since=0", "boss")).json();
  expect(msgs.length).toBe(1);
  expect(msgs[0].seq).toBe(1);
  expect(msgs[0].senderId).toBe("boss");
  expect(msgs[0].content.text).toBe("order");
});

test("member.add seats a new agent into the room", async () => {
  const h = harness(); await seed(h);
  await h.reg("late");
  const r = await h.result(await h.rpc("boss", "member.add", { room: "team", agent: "late" }));
  expect(r).toEqual({ added: "late", room: "team" });
  const g: any = await (await h.req("GET", "/groups/team", "boss")).json();
  expect(g.members.sort()).toEqual(["boss", "late", "w1", "w2"]);
});

test("member.remove removes its membership + cursor rows", async () => {
  const h = harness(); await seed(h);
  const r = await h.result(await h.rpc("w1", "member.remove", { room: "team", agent: "boss" })); // remove boss, by another member
  expect(r).toEqual({ removed: "boss", room: "team" });
  expect(h.exists("memberships", "agent_id", "boss")).toBe(false);
  expect(h.exists("cursors", "agent_id", "boss")).toBe(false);
  const g: any = await (await h.req("GET", "/groups/team", "w1")).json();
  expect(g.members.sort()).toEqual(["w1", "w2"]);
});

test("room.delete cascades every channel table and returns members", async () => {
  const h = harness(); await seed(h);
  const cid = h.channelId();
  const r = await h.result(await h.rpc("boss", "room.delete", { room: "team" }));
  expect(r.deleted).toBe("team");
  expect(r.members.sort()).toEqual(["boss", "w1", "w2"]);
  for (const [tbl, col] of [["channels", "id"], ["memberships", "channel_id"], ["messages", "channel_id"], ["cursors", "channel_id"], ["delivered", "channel_id"]] as const) {
    expect(h.exists(tbl, col, cid)).toBe(false);
  }
  expect(await (await h.req("GET", "/groups", "boss")).json()).toEqual([]);
});

test("room.delete / member.remove require room membership (error 403 for a non-member)", async () => {
  const h = harness(); await seed(h);
  await h.reg("stranger");
  expect((await (await h.rpc("stranger", "room.delete", { room: "team" })).json() as any).error.code).toBe(403);
  expect((await (await h.rpc("stranger", "member.remove", { room: "team", agent: "w1" })).json() as any).error.code).toBe(403);
});

test("room.delete on a nonexistent group returns error 404", async () => {
  const h = harness(); await seed(h);
  const res = await h.rpc("boss", "room.delete", { room: "ghost" });
  expect((await res.json() as any).error.code).toBe(404);
});
