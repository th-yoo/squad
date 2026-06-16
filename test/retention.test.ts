import { test, expect } from "bun:test";
import { freshDb } from "./helpers.ts";
import { pruneOld } from "../src/retention.ts";
import * as msg from "../src/messages.ts";

test("pruneOld keeps last retainMin per channel and recent-by-time; never touches running rows", () => {
  const db = freshDb();
  db.run("INSERT INTO channels (id, kind, next_seq, turn_budget, created_at) VALUES ('c','room',1,20,0)");
  for (let i = 0; i < 10; i++) {
    msg.appendMessage(db, { id: `m${i}`, channelId: "c", senderId: "a", role: "agent", kind: "text", content: {}, ts: 1000 });
  }
  db.run("INSERT INTO spawn_runs (id, agent_id, status, started_at, ended_at) VALUES ('old','a','ok',0,1000)");
  db.run("INSERT INTO spawn_runs (id, agent_id, status, started_at) VALUES ('live','a','running',0)");

  const res = pruneOld(db, { retentionDays: 1, retainMin: 3 }, 1000 + 2 * 86400_000);

  const remaining = db.query<{ n: number }, []>("SELECT COUNT(*) n FROM messages").get()!;
  expect(remaining.n).toBe(3);                 // kept last retainMin
  expect(res.messagesDeleted).toBe(7);
  expect(db.query("SELECT id FROM spawn_runs WHERE status='running'").all().length).toBe(1); // live untouched
});

test("pruneOld is a no-op when retentionDays<=0", () => {
  const db = freshDb();
  db.run("INSERT INTO channels (id, kind, next_seq, turn_budget, created_at) VALUES ('c','room',1,20,0)");
  msg.appendMessage(db, { id: "m", channelId: "c", senderId: "a", role: "agent", kind: "text", content: {}, ts: 0 });
  expect(pruneOld(db, { retentionDays: 0, retainMin: 1 }, 9e12).messagesDeleted).toBe(0);
});
