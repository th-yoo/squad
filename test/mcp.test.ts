import { test, expect } from "bun:test";
import { openDb } from "../src/db.ts";
import { Sse } from "../src/sse.ts";
import { makeTools } from "../src/mcp.ts";
import * as reg from "../src/registry.ts";
import * as groups from "../src/groups.ts";

function fx() {
  const db = openDb(":memory:");
  const cfg: any = { turnBudget: 100, inboxPeek: 5, workdirRoot: "/", envDenylist: [] };
  const card = (id: string, autoSpawn: boolean) => ({ id, name: id, autoSpawn, spawn: { mode: "resumable", cwd: "/" } });
  reg.registerAgent(db, cfg, card("boss", false));
  groups.createGroup(db, cfg, "team", "boss");
  const sse = new Sse();
  const orch: any = { enqueue() {}, armFallback() {} };
  const tools = makeTools({ db, cfg, sse, orch, now: () => 1 });
  const join = (id: string) => { reg.registerAgent(db, cfg, card(id, false)); groups.joinGroup(db, "team", id); };
  return { db, cfg, sse, tools, join };
}

test("next_message returns immediately when there is already unread", async () => {
  const { tools, join } = fx();
  join("p1");
  await tools.send({ agentId: "boss", group: "team", text: "pre-order" }); // sits in p1 inbox
  const got = await tools.next_message({ agentId: "p1" });
  expect(got.messages.at(-1).content.text).toBe("pre-order");
});

test("send delivers live to a parked next_message (warm)", async () => {
  const { tools, join } = fx();
  join("p1");
  const parked = tools.next_message({ agentId: "p1" });           // no unread → parks
  const r = await tools.send({ agentId: "boss", group: "team", text: "do X" });
  expect(r.delivered).toContainEqual({ to: "p1", status: "warm" });
  const got = await parked;                                        // resolved by the send
  expect(got.messages.at(-1).content.text).toBe("do X");
});

test("send reports an offline recipient and does not spawn", async () => {
  const { tools, join } = fx();
  join("p1");
  const r = await tools.send({ agentId: "boss", group: "team", text: "do X" });
  expect(r.delivered).toContainEqual({ to: "p1", status: "offline" });
});

test("second next_message while one is parked rejects with already-parked", async () => {
  const { tools, join } = fx();
  join("p1");
  tools.next_message({ agentId: "p1" });                          // parks
  await expect(tools.next_message({ agentId: "p1" })).rejects.toThrow("already-parked");
});
