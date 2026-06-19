import { test, expect } from "bun:test";
import { openDb } from "../src/db.ts";
import * as msg from "../src/messages.ts";
import { CrossChannelIdError } from "../src/messages.ts";

function room(db: any, id = "c") {
  db.run("INSERT INTO channels (id, next_seq, created_at) VALUES (?, 1, 0)", [id]);
  return id;
}
const nm = (id: string, sender: string, channelId = "c") => ({
  id, channelId, senderId: sender, role: "agent" as const, kind: "text" as const, content: { text: id }, ts: 1,
});

test("appendMessage assigns monotonic seq per channel", () => {
  const db = openDb(":memory:"); room(db);
  expect(msg.appendMessage(db, nm("m1", "a")).seq).toBe(1);
  expect(msg.appendMessage(db, nm("m2", "a")).seq).toBe(2);
});

test("appendMessage is idempotent on id (no new seq, returns existing)", () => {
  const db = openDb(":memory:"); room(db);
  const first = msg.appendMessage(db, nm("m1", "a"));
  const again = msg.appendMessage(db, nm("m1", "a"));
  expect(again.seq).toBe(first.seq);
  expect(db.query("SELECT COUNT(*) n FROM messages").get()).toEqual({ n: 1 });
  expect(db.query("SELECT next_seq FROM channels WHERE id='c'").get()).toEqual({ next_seq: 2 });
});

test("appendMessage scopes idempotency per channel (cross-channel id is rejected)", () => {
  const db = openDb(":memory:");
  room(db, "c1");
  room(db, "c2");
  // id "dup" to c1 succeeds.
  expect(msg.appendMessage(db, nm("dup", "a", "c1")).channelId).toBe("c1");
  // same id "dup" to a DIFFERENT channel throws CrossChannelIdError.
  expect(() => msg.appendMessage(db, nm("dup", "a", "c2"))).toThrow(CrossChannelIdError);
  // re-sending id "dup" to the SAME channel is still idempotent (no throw, returns existing).
  const again = msg.appendMessage(db, nm("dup", "a", "c1"));
  expect(again.channelId).toBe("c1");
  expect(again.id).toBe("dup");
  expect(db.query("SELECT COUNT(*) n FROM messages").get()).toEqual({ n: 1 });
});

test("unreadFrom returns seq>since AND excludes the agent's own messages", () => {
  const db = openDb(":memory:"); room(db);
  msg.appendMessage(db, nm("m1", "a"));     // seq 1
  msg.appendMessage(db, nm("m2", "w"));     // seq 2 (own)
  msg.appendMessage(db, nm("m3", "a"));     // seq 3
  const unread = msg.unreadFrom(db, "c", "w", 0);
  expect(unread.map((m) => m.id)).toEqual(["m1", "m3"]);
});

test("unreadFrom honors the --to recipient subset (scoped to listed agents; broadcast to all)", () => {
  const db = openDb(":memory:"); room(db);
  // a scoped message from x to ONLY a (seq 1), then a broadcast from x (seq 2, `to` absent).
  msg.appendMessage(db, { ...nm("scoped", "x"), to: ["a"] });
  msg.appendMessage(db, nm("bcast", "x"));

  // recipient a (not the sender) sees both the scoped message and the broadcast.
  expect(msg.unreadFrom(db, "c", "a", 0).map((m) => m.id)).toEqual(["scoped", "bcast"]);
  // non-recipient b sees ONLY the broadcast — the scoped message is filtered out.
  expect(msg.unreadFrom(db, "c", "b", 0).map((m) => m.id)).toEqual(["bcast"]);
});

test("getSince returns all messages with seq > since", () => {
  const db = openDb(":memory:"); room(db);
  msg.appendMessage(db, nm("m1", "a"));
  msg.appendMessage(db, nm("m2", "a"));
  expect(msg.getSince(db, "c", 1).map((m) => m.id)).toEqual(["m2"]);
});
