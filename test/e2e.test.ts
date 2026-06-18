import { test, expect } from "bun:test";
import { openDb } from "../src/db.ts";
import { Sse } from "../src/sse.ts";
import { makeTools } from "../src/mcp.ts";
import * as reg from "../src/registry.ts";
import * as groups from "../src/groups.ts";

// Pure-bus recursive army: prove boss→platoon→squad refine-down / report-up via LIVE members
// (parked next_message resolved by send over SSE). No orchestrator, no spawn.
test("recursive army via live members: order refines down, report aggregates up (no spawn)", async () => {
  const db = openDb(":memory:");
  const cfg: any = { turnBudget: 100, inboxPeek: 20, workdirRoot: "/", envDenylist: [] };
  const sse = new Sse();
  const tools = makeTools({ db, cfg, sse, now: () => 1 });
  const card = (id: string) => ({ id, name: id, autoSpawn: false, spawn: { mode: "resumable", cwd: "/" } });

  // org: boss(master of company) ; plt1 is a slave in company AND master of platoon1 ; sqd is a slave in platoon1
  for (const id of ["boss", "plt1", "sqd"]) reg.registerAgent(db, cfg, card(id));
  groups.createGroup(db, cfg, "company", "boss");
  groups.joinGroup(db, "company", "plt1");
  groups.createGroup(db, cfg, "platoon1", "plt1");
  groups.joinGroup(db, "platoon1", "sqd");

  const text1 = (g: { messages: unknown[] }) => (g.messages[0] as any).content?.text ?? "";
  const nm = (id: string) => tools.next_message({ agentId: id });   // park (or drain pending)

  // park all leaves first, then drive the chain hop by hop
  const sqdWait = nm("sqd");
  const plt1Wait = nm("plt1");
  const bossWait = nm("boss");

  tools.send({ agentId: "boss", group: "company", text: "take the hill" });     // → wakes plt1 in company
  expect(text1(await plt1Wait)).toBe("take the hill");

  tools.send({ agentId: "plt1", group: "platoon1", text: "refined: take the hill" }); // → wakes sqd
  expect(text1(await sqdWait)).toBe("refined: take the hill");
  const plt1Wait2 = nm("plt1");                                                  // plt1 re-parks for the report

  tools.send({ agentId: "sqd", group: "platoon1", text: "done: refined: take the hill" }); // → wakes plt1
  expect(text1(await plt1Wait2)).toBe("done: refined: take the hill");

  tools.send({ agentId: "plt1", group: "company", text: "report up: done" });    // → wakes boss
  expect(text1(await bossWait)).toBe("report up: done");
});
