import { test, expect } from "bun:test";
import { dispatch } from "../src/dispatch.ts";
import { openDb } from "../src/db.ts";
import { Sse } from "../src/sse.ts";
import * as reg from "../src/registry.ts";
import * as groups from "../src/groups.ts";
import * as msg from "../src/messages.ts";

function fixture() {
  const db = openDb(":memory:");
  const cfg: any = { turnBudget: 100, inboxPeek: 5, workdirRoot: "/", envDenylist: [] };
  const card = (id: string) => ({ id, name: id, autoSpawn: false, spawn: { mode: "resumable", cwd: "/" } });
  reg.registerAgent(db, cfg, card("boss"));
  reg.registerAgent(db, cfg, card("w"));
  groups.createGroup(db, cfg, "team", "boss");
  groups.joinGroup(db, "team", "w");
  return { db, cfg };
}

test("dispatch resolves a parked waiter (live delivery)", () => {
  const { db, cfg } = fixture();
  const sse = new Sse();
  let got: any = null;
  sse.parkWaiter("w", (p) => { got = p; });
  const chan = groups.resolveGroupId(db, "team")!;
  msg.appendMessage(db, { id: "m1", channelId: chan, senderId: "boss", role: "agent", kind: "text", content: { text: "hi" }, ts: 1 });
  dispatch(db, cfg, sse, chan, "boss", () => 1);
  expect(got).toEqual({ channelId: chan }); // warm waiter resolved live
});

test("dispatch leaves an OFFLINE member's order queued (no spawn — pure bus)", () => {
  const { db, cfg } = fixture();
  const sse = new Sse();                         // w is NOT parked → offline
  const chan = groups.resolveGroupId(db, "team")!;
  msg.appendMessage(db, { id: "m1", channelId: chan, senderId: "boss", role: "agent", kind: "text", content: { text: "hi" }, ts: 1 });
  dispatch(db, cfg, sse, chan, "boss", () => 1);  // must not throw; nothing spawned
  // the order simply sits in messages — w reads it on reconnect
  expect(msg.unreadFrom(db, chan, "w", reg.getCursor(db, chan, "w")).length).toBe(1);
});
