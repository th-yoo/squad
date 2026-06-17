import { test, expect } from "bun:test";
import { openDb } from "../src/db.ts";
import * as reg from "../src/registry.ts";
import * as groups from "../src/groups.ts";
import { buildApp } from "../src/http.ts";
import { Sse } from "../src/sse.ts";

const cfg: any = { workdirRoot: "/", allowedTools: ["Read"], envDenylist: ["PATH"], turnBudget: 10 };
const card = (id: string) => ({ id, name: id, spawn: { mode: "resumable" as const, cwd: "/" }, autoSpawn: false });

test("renameAgent rewrites the id across agents, memberships, master, cursors", () => {
  const db = openDb(":memory:");
  reg.registerAgent(db, cfg, card("boss"));
  groups.createGroup(db, cfg, "ops", "boss");        // boss = master + member
  reg.setCursor(db, "group_ops", "boss", 0);
  reg.renameAgent(db, "boss", "main-ct");
  expect(reg.getAgent(db, "boss")).toBeNull();
  expect(reg.getAgent(db, "main-ct")).not.toBeNull();
  expect(reg.getAgent(db, "main-ct")!.card.id).toBe("main-ct");          // card_json patched too
  expect(groups.listGroups(db)).toEqual([{ name: "ops", masterId: "main-ct", members: ["main-ct"] }]);
});

test("renameAgent rejects a collision and a missing agent", () => {
  const db = openDb(":memory:");
  reg.registerAgent(db, cfg, card("boss"));
  reg.registerAgent(db, cfg, card("taken"));
  expect(() => reg.renameAgent(db, "boss", "taken")).toThrow();    // newId exists
  expect(() => reg.renameAgent(db, "ghost", "main-ct")).toThrow(); // oldId missing
});

test("POST /rename renames the calling agent", async () => {
  const db = openDb(":memory:");
  const orch: any = { enqueue() {}, armFallback() {}, noteAgentActivity() {} };
  const app = buildApp({ db, cfg: { ...cfg, inboxPeek: 5 } as any, orchestrator: orch, sse: new Sse(), now: () => 1 });
  await app(new Request("http://x/agents", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(card("boss")) }));
  const res = await app(new Request("http://x/rename", { method: "POST", headers: { "content-type": "application/json", "x-squad-agent": "boss" }, body: JSON.stringify({ to: "main-ct" }) }));
  expect(res.ok).toBe(true);
  expect(await res.json()).toEqual({ ok: true, from: "boss", to: "main-ct" });
  expect(reg.getAgent(db, "boss")).toBeNull();
  expect(reg.getAgent(db, "main-ct")).not.toBeNull();
});
