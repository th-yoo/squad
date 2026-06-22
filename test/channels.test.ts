import { test, expect } from "bun:test";
import { freshDb } from "./helpers.ts";
import * as ch from "../src/channels.ts";
import * as reg from "../src/registry.ts";
import * as groups from "../src/groups.ts";
import { appendMessage } from "../src/messages.ts";

function seed(db: any, ids: string[]) {
  for (const id of ids) reg.registerAgent(db, { id, name: id });
}
function room(db: any, name: string, members: string[]) {
  const g = groups.createGroup(db, name);
  for (const m of members) ch.addMember(db, g.channelId, m, false);
  return g.channelId;
}

test("addMember seats members; recipients lists them", () => {
  const db = freshDb();
  seed(db, ["a", "b"]);
  const c = room(db, "room1", ["a", "b"]);
  expect(ch.recipients(db, c).sort()).toEqual(["a", "b"]);
  expect(ch.isMember(db, c, "a")).toBe(true);
  expect(ch.isMember(db, c, "nobody")).toBe(false);
});

test("maxSeq is 0 for an empty room and tracks appended messages", () => {
  const db = freshDb();
  const c = room(db, "r", []);
  expect(ch.maxSeq(db, c)).toBe(0);
  appendMessage(db, { id: "m1", channelId: c, senderId: "a", role: "agent", kind: "text", content: "hi", ts: Date.now() });
  appendMessage(db, { id: "m2", channelId: c, senderId: "a", role: "agent", kind: "text", content: "yo", ts: Date.now() });
  expect(ch.maxSeq(db, c)).toBe(2);
});

test("addMember initializes cursor+delivered to current max (no backfill)", () => {
  const db = freshDb();
  seed(db, ["a", "b"]);
  const c = room(db, "r", ["a"]);
  db.run("UPDATE channels SET next_seq=6 WHERE id=?", [c]); // pretend 5 messages exist
  expect(ch.maxSeq(db, c)).toBe(5);
  ch.addMember(db, c, "b", false);
  expect(reg.getCursor(db, c, "b")).toBe(5);
  expect(reg.getDelivered(db, c, "b")).toBe(5);
});

test("addMember with backfill=true starts the cursor at 0", () => {
  const db = freshDb();
  seed(db, ["a"]);
  const c = room(db, "r", []);
  db.run("UPDATE channels SET next_seq=6 WHERE id=?", [c]);
  ch.addMember(db, c, "a", true);
  expect(reg.getCursor(db, c, "a")).toBe(0);
  expect(reg.getDelivered(db, c, "a")).toBe(0);
});

test("addMember is idempotent and does not reset cursors on re-add", () => {
  const db = freshDb();
  seed(db, ["a"]);
  const c = room(db, "r", ["a"]);
  reg.setCursor(db, c, "a", 4);
  reg.setDelivered(db, c, "a", 4);
  ch.addMember(db, c, "a", false); // already a member; must not reset
  expect(reg.getCursor(db, c, "a")).toBe(4);
  expect(reg.getDelivered(db, c, "a")).toBe(4);
});

test("recipientInfos excludes the sender and carries pane/socket/status", () => {
  const db = freshDb();
  seed(db, ["a", "boss"]);
  const c = room(db, "r", ["a", "boss"]);
  const infos = ch.recipientInfos(db, c, "boss");
  expect(infos.map((i) => i.agentId)).toEqual(["a"]);
  // freshly seated members have no pane and default online status + claude kind (no ACP fields)
  expect(infos[0]).toEqual({ agentId: "a", pane: null, socket: null, status: "online", kind: "claude", endpoint: null, connId: null, sessionId: null });
});

test("recipientInfos with empty exclude returns everyone", () => {
  const db = freshDb();
  seed(db, ["a", "b"]);
  const c = room(db, "r", ["a", "b"]);
  expect(ch.recipientInfos(db, c, "").map((i) => i.agentId).sort()).toEqual(["a", "b"]);
});

test("setMembershipPane registers pane/socket and agentForPane resolves online seats", () => {
  const db = freshDb();
  seed(db, ["a", "b"]);
  const c = room(db, "r", ["a", "b"]);
  ch.setMembershipPane(db, c, "a", "%5", "/tmp/sock");
  const infos = ch.recipientInfos(db, c, "");
  const a = infos.find((i) => i.agentId === "a")!;
  expect(a).toEqual({ agentId: "a", pane: "%5", socket: "/tmp/sock", status: "online", kind: "claude", endpoint: null, connId: null, sessionId: null });
  expect(ch.agentForPane(db, "%5")).toBe("a");
  expect(ch.agentForPane(db, "%99")).toBeNull();
});

test("setMembershipAcp seats a goose-acp member with endpoint + handshake ids (no pane)", () => {
  const db = freshDb();
  seed(db, ["gb"]);
  const c = room(db, "r", ["gb"]);
  ch.setMembershipAcp(db, c, "gb", "http://127.0.0.1:3284", "conn-1", "sess-1");
  const gb = ch.recipientInfos(db, c, "").find((i) => i.agentId === "gb")!;
  expect(gb.kind).toBe("goose-acp");
  expect(gb.pane).toBeNull();
  expect(gb.endpoint).toBe("http://127.0.0.1:3284");
  expect(gb.connId).toBe("conn-1");
  expect(gb.sessionId).toBe("sess-1");
  expect(gb.status).toBe("online");
});

test("markMemberOffline flips a pane-less (goose-acp) member offline by (channel, agent)", () => {
  const db = freshDb();
  seed(db, ["gb"]);
  const c = room(db, "r", ["gb"]);
  ch.setMembershipAcp(db, c, "gb", "http://x", "conn", "sess");
  expect(ch.recipientInfos(db, c, "").find((i) => i.agentId === "gb")!.status).toBe("online");
  ch.markMemberOffline(db, c, "gb"); // markPaneOffline(null) would be a no-op; this targets the row
  expect(ch.recipientInfos(db, c, "").find((i) => i.agentId === "gb")!.status).toBe("offline");
});

test("setMembershipPane records member kind (goose) and recipientInfos carries it", () => {
  const db = freshDb();
  seed(db, ["g"]);
  const c = room(db, "r", ["g"]);
  ch.setMembershipPane(db, c, "g", "%8", null, "goose");
  const g = ch.recipientInfos(db, c, "").find((i) => i.agentId === "g")!;
  expect(g.kind).toBe("goose");
  expect(g.pane).toBe("%8");
});

test("markPaneOffline flips status and removes the pane from agentForPane", () => {
  const db = freshDb();
  seed(db, ["a"]);
  const c = room(db, "r", ["a"]);
  ch.setMembershipPane(db, c, "a", "%7", null);
  expect(ch.agentForPane(db, "%7")).toBe("a");
  ch.markPaneOffline(db, "%7");
  expect(ch.agentForPane(db, "%7")).toBeNull(); // only status='online' resolves
  const a = ch.recipientInfos(db, c, "").find((i) => i.agentId === "a")!;
  expect(a.status).toBe("offline");
  expect(a.pane).toBe("%7"); // pane is retained, just offline
});

test("setMembershipPane flips a seat back online (re-join after death)", () => {
  const db = freshDb();
  seed(db, ["a"]);
  const c = room(db, "r", ["a"]);
  ch.setMembershipPane(db, c, "a", "%1", null);
  ch.markPaneOffline(db, "%1");
  expect(ch.agentForPane(db, "%1")).toBeNull();
  ch.setMembershipPane(db, c, "a", "%2", "/sock"); // re-join on a fresh pane
  expect(ch.agentForPane(db, "%2")).toBe("a");
  expect(ch.agentForPane(db, "%1")).toBeNull();
});

test("removeMember drops the seat plus its cursor/delivered rows", () => {
  const db = freshDb();
  seed(db, ["a", "b"]);
  const c = room(db, "r", ["a", "b"]);
  reg.setCursor(db, c, "b", 3);
  reg.setDelivered(db, c, "b", 3);
  ch.removeMember(db, c, "b");
  expect(ch.isMember(db, c, "b")).toBe(false);
  expect(ch.recipients(db, c)).toEqual(["a"]);
  expect(reg.getCursor(db, c, "b")).toBe(0);    // row gone → default 0
  expect(reg.getDelivered(db, c, "b")).toBe(0);
});
