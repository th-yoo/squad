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
  const card = (id: string, autoSpawn: boolean) => ({ id, name: id, autoSpawn, spawn: { mode: "resumable", cwd: "/" } });
  reg.registerAgent(db, cfg, card("boss", false));
  reg.registerAgent(db, cfg, card("w", true));
  groups.createGroup(db, cfg, "team", "boss");
  groups.joinGroup(db, "team", "w");
  return { db, cfg };
}

test("dispatch enqueues a cold autoSpawn recipient (behavior preserved)", () => {
  const { db, cfg } = fixture();
  const sse = new Sse();
  const enqueued: string[] = [];
  const orch: any = { enqueue: (a: string) => enqueued.push(a), armFallback: () => {} };
  const chan = groups.resolveGroupId(db, "team")!;
  msg.appendMessage(db, { id: "m1", channelId: chan, senderId: "boss", role: "agent", kind: "text", content: { text: "hi" }, ts: 1 });
  dispatch(db, cfg, orch, sse, chan, "boss", () => 1);
  expect(enqueued).toEqual(["w"]); // cold + autoSpawn → spawn
});

test("dispatch resolves a parked waiter instead of poking/spawning", () => {
  const { db, cfg } = fixture();
  const sse = new Sse();
  let got: any = null;
  sse.parkWaiter("w", (p) => { got = p; });
  const enqueued: string[] = [];
  const orch: any = { enqueue: (a: string) => enqueued.push(a), armFallback: () => {} };
  const chan = groups.resolveGroupId(db, "team")!;
  msg.appendMessage(db, { id: "m1", channelId: chan, senderId: "boss", role: "agent", kind: "text", content: { text: "hi" }, ts: 1 });
  dispatch(db, cfg, orch, sse, chan, "boss", () => 1);
  expect(got).toEqual({ channelId: chan }); // warm waiter resolved
  expect(enqueued).toEqual([]);             // not spawned
});
