import { test, expect } from "bun:test";
import { freshDb } from "./helpers.ts";
import { buildApp } from "../src/http.ts";

// Flat multi-room chat e2e, driven through the in-process HTTP handler.
// No spawning / SSE / orchestrator anymore: members join rooms (with fake panes — pty
// delivery is a no-op for unregistered/dead panes), send messages, and we assert the
// shared state via the message log + /inbox + cursor advance. No injection.

const app = () => buildApp({ db: freshDb(), cfg: { inboxPeek: 20 }, now: () => 1 });

const R = (method: string, path: string, body?: unknown) =>
  new Request("http://x" + path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

// identity now lives inside params.as (null identity → omitted, drives the 401/403 paths).
const rpc = async (handle: any, as: string | null, method: string, params?: Record<string, unknown>) => {
  const p = { ...(as ? { as } : {}), ...(params ?? {}) };
  const res = await handle(R("POST", "/rpc", { id: 1, method, params: p }));
  return res.json() as Promise<any>;
};
// GET reads need no identity, except /inbox which takes ?agent=<id>.
const getJson = async (handle: any, path: string, as: string | null = null) => {
  const full = as ? path + (path.includes("?") ? "&" : "?") + "agent=" + encodeURIComponent(as) : path;
  const res = await handle(R("GET", full));
  return { ok: res.ok, body: await res.json() as any };
};

test("two agents chat in a room: join, send, unread, reply, read advances cursor", async () => {
  const handle = app();

  // alice and bob join "ops" with fake tmux panes (delivery is a no-op for these panes).
  expect((await rpc(handle, "alice", "room.join", { room: "ops", pane: "%1", socket: "/s" })).result).toEqual({ joined: "ops" });
  expect((await rpc(handle, "bob", "room.join", { room: "ops", pane: "%2", socket: "/s" })).result).toEqual({ joined: "ops" });

  // both are members.
  const members = (await getJson(handle, "/groups/ops/members")).body.map((m: any) => m.agentId).sort();
  expect(members).toEqual(["alice", "bob"]);

  // alice speaks → bob has 1 unread, alice has 0 (own message).
  await rpc(handle, "alice", "msg.send", { room: "ops", text: "standup in 5" });
  expect((await getJson(handle, "/inbox", "bob")).body).toMatchObject([{ group: "ops", unread: 1 }]);
  expect((await getJson(handle, "/inbox", "alice")).body).toEqual([]);

  // bob reads the log from his cursor, then advances it → inbox clears.
  let bobInbox = (await getJson(handle, "/inbox", "bob")).body[0];
  const feed = (await getJson(handle, `/groups/ops/messages?since=${bobInbox.cursor}`)).body;
  expect(feed.map((m: any) => m.content.text)).toEqual(["standup in 5"]);
  await rpc(handle, "bob", "cursor.advance", { room: "ops", seq: bobInbox.latestSeq });
  expect((await getJson(handle, "/inbox", "bob")).body).toEqual([]);

  // bob replies → now alice has 1 unread and sees the reply.
  await rpc(handle, "bob", "msg.send", { room: "ops", text: "on my way" });
  const aliceInbox = (await getJson(handle, "/inbox", "alice")).body;
  expect(aliceInbox).toMatchObject([{ group: "ops", unread: 1 }]);
  expect(aliceInbox[0].peek[0].content.text).toBe("on my way");
  expect(aliceInbox[0].peek[0].senderId).toBe("bob");

  // full log has both messages in order.
  const log = (await getJson(handle, "/groups/ops/messages?since=0")).body;
  expect(log.map((m: any) => `${m.senderId}:${m.content.text}`)).toEqual([
    "alice:standup in 5",
    "bob:on my way",
  ]);
});

test("multiple rooms are isolated; a member only sees rooms it joined", async () => {
  const handle = app();
  await rpc(handle, "alice", "room.join", { room: "ops", pane: "%1", socket: "/s" });
  await rpc(handle, "bob", "room.join", { room: "ops", pane: "%2", socket: "/s" });
  await rpc(handle, "alice", "room.join", { room: "dev", pane: "%1", socket: "/s" });
  await rpc(handle, "carol", "room.join", { room: "dev", pane: "%3", socket: "/s" });

  // two rooms exist.
  const rooms = (await getJson(handle, "/groups")).body.map((g: any) => g.name).sort();
  expect(rooms).toEqual(["dev", "ops"]);

  // a message in "dev" reaches carol but not bob (who isn't in dev).
  await rpc(handle, "alice", "msg.send", { room: "dev", text: "deploy?" });
  expect((await getJson(handle, "/inbox", "carol")).body).toMatchObject([{ group: "dev", unread: 1 }]);
  expect((await getJson(handle, "/inbox", "bob")).body).toEqual([]);

  // alice is in both rooms but her own "dev" message is not unread for her.
  expect((await getJson(handle, "/inbox", "alice")).body).toEqual([]);

  // a message in "ops" reaches bob, and carol (only in dev) still sees nothing new.
  await rpc(handle, "bob", "msg.send", { room: "ops", text: "ship it" });
  expect((await getJson(handle, "/inbox", "alice")).body).toMatchObject([{ group: "ops", unread: 1 }]);
  expect((await getJson(handle, "/inbox", "carol")).body).toMatchObject([{ group: "dev", unread: 1 }]);
});

test("member.add lets a third agent into the conversation; room.delete tears it down", async () => {
  const handle = app();
  await rpc(handle, "alice", "room.join", { room: "ops", pane: "%1", socket: "/s" });
  await rpc(handle, "alice", "msg.send", { room: "ops", text: "msg before carol" });

  // alice adds carol; carol starts caught-up (only sees post-join messages).
  await rpc(handle, "alice", "member.add", { room: "ops", agent: "carol" });
  expect((await getJson(handle, "/inbox", "carol")).body).toEqual([]); // didn't see the pre-join msg

  await rpc(handle, "alice", "msg.send", { room: "ops", text: "welcome carol" });
  expect((await getJson(handle, "/inbox", "carol")).body).toMatchObject([{ group: "ops", unread: 1 }]);

  // deleting the room removes it and its members.
  const del = await rpc(handle, "alice", "room.delete", { room: "ops" });
  expect(del.result.deleted).toBe("ops");
  expect(del.result.members.sort()).toEqual(["alice", "carol"]);
  expect((await getJson(handle, "/groups")).body).toEqual([]);
  expect((await getJson(handle, "/groups/ops")).ok).toBe(false); // gone
});

test("non-member send is rejected (403)", async () => {
  const handle = app();
  await rpc(handle, "alice", "room.create", { room: "ops" });
  const r = await rpc(handle, "stranger", "msg.send", { room: "ops", text: "let me in" });
  expect(r.result).toBeUndefined();
  expect(r.error.code).toBe(403);
  expect(r.error.message).toContain("not a member");
});
