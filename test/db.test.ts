import { test, expect } from "bun:test";
import { openDb } from "../src/db.ts";

test("openDb creates all tables and the partial unique index", () => {
  const db = openDb(":memory:");
  const tables = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name);
  for (const t of ["agents", "channels", "cursors", "delivered", "memberships", "messages", "spawn_runs"]) {
    expect(tables).toContain(t);
  }
  const idx = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name);
  expect(idx).toContain("sr_one_running");
  expect(idx).toContain("msg_chan_seq");
});

test("openDb enforces UNIQUE(channel_id, seq) on messages", () => {
  const db = openDb(":memory:");
  db.run("INSERT INTO channels (id, kind, next_seq, turn_budget, created_at) VALUES ('c', 'room', 1, 20, 0)");
  const ins = (id: string) => db.run(
    "INSERT INTO messages (id, channel_id, seq, sender_id, role, kind, content_json, in_reply_to, ts) " +
    "VALUES (?, 'c', 1, 's', 'agent', 'text', '{}', NULL, 0)", [id]);
  ins("m1");
  expect(() => ins("m2")).toThrow(); // same (channel_id, seq)
});

test("channels table has group_name + master_id and a partial-unique group index", () => {
  const db = openDb(":memory:");
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(channels)").all().map((r) => r.name);
  expect(cols).toContain("group_name");
  expect(cols).toContain("master_id");
  // partial-unique: two NULL group_name rooms are allowed; duplicate names are not
  db.run("INSERT INTO channels (id, kind, next_seq, turn_budget, created_at) VALUES ('a','room',1,20,0)");
  db.run("INSERT INTO channels (id, kind, next_seq, turn_budget, created_at) VALUES ('b','room',1,20,0)"); // both NULL → ok
  db.run("INSERT INTO channels (id, kind, group_name, next_seq, turn_budget, created_at) VALUES ('g1','room','team',1,20,0)");
  expect(() => db.run("INSERT INTO channels (id, kind, group_name, next_seq, turn_budget, created_at) VALUES ('g2','room','team',1,20,0)")).toThrow();
});
