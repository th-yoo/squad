import { test, expect } from "bun:test";
import { openDb } from "../src/db.ts";

test("openDb creates all tables and the message index", () => {
  const db = openDb(":memory:");
  const tables = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name);
  for (const t of ["agents", "channels", "cursors", "delivered", "memberships", "messages"]) {
    expect(tables).toContain(t);
  }
  const idx = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name);
  expect(idx).toContain("msg_chan_seq");
});

test("openDb enforces UNIQUE(channel_id, seq) on messages", () => {
  const db = openDb(":memory:");
  db.run("INSERT INTO channels (id, next_seq, created_at) VALUES ('c', 1, 0)");
  const ins = (id: string) => db.run(
    "INSERT INTO messages (id, channel_id, seq, sender_id, role, kind, content_json, in_reply_to, ts) " +
    "VALUES (?, 'c', 1, 's', 'agent', 'text', '{}', NULL, 0)", [id]);
  ins("m1");
  expect(() => ins("m2")).toThrow(); // same (channel_id, seq)
});

test("channels has group_name (not master_id) + a partial-unique group index", () => {
  const db = openDb(":memory:");
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(channels)").all().map((r) => r.name);
  expect(cols).toContain("group_name");
  expect(cols).not.toContain("master_id"); // dropped in the flat-chat redesign
  // partial-unique: two NULL group_name rooms are allowed; duplicate names are not
  db.run("INSERT INTO channels (id, next_seq, created_at) VALUES ('a',1,0)");
  db.run("INSERT INTO channels (id, next_seq, created_at) VALUES ('b',1,0)"); // both NULL → ok
  db.run("INSERT INTO channels (id, group_name, next_seq, created_at) VALUES ('g1','team',1,0)");
  expect(() => db.run("INSERT INTO channels (id, group_name, next_seq, created_at) VALUES ('g2','team',1,0)")).toThrow();
});

test("memberships carries the pane registry columns", () => {
  const db = openDb(":memory:");
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(memberships)").all().map((r) => r.name);
  for (const c of ["channel_id", "agent_id", "pane", "tmux_socket", "status"]) expect(cols).toContain(c);
});
