import { test, expect } from "bun:test";
import { freshDb, FakeSpawnWorker, TestClock } from "./helpers.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import { Sse } from "../src/sse.ts";
import { buildApp } from "../src/http.ts";
import { main, type SpawnReq } from "../cli/squad.ts";

function harness() {
  const db = freshDb();
  // workdirRoot "/" (the v2 default) so `squad register` — which sends cwd=process.cwd()
  // (the test runner's dir, NOT under /work) — passes validateAgentCard's cwd check.
  const cfg = { turnBudget: 20, inboxPeek: 20, workdirRoot: "/", allowedTools: ["Read"], envDenylist: ["PATH"], maxConcurrentSlaves: 4, spawnRetries: 2, spawnTimeoutMs: 1000, pokeFallbackMs: 30000, claudeBin: "claude", serverUrl: "http://x", permissionMode: "" };
  const orch = new Orchestrator(db, cfg as any, new FakeSpawnWorker(), new TestClock());
  const app = buildApp({ db, cfg: cfg as any, orchestrator: orch, sse: new Sse(), now: () => 1 });
  const spawns: SpawnReq[] = [];
  const run = (argv: string[], as?: string) =>
    main(argv, { SQUAD_SERVER_URL: "http://x", ...(as ? { SQUAD_AGENT_ID: as } : {}) }, (req) => app(req), (r) => { spawns.push(r); });
  return { run, spawns };
}

test("register --master creates a group + seats the master", async () => {
  const { run } = harness();
  const r = await run(["register", "--as", "boss", "--group", "team", "--master"]);
  expect(r.code).toBe(0);
  const groups = JSON.parse((await run(["groups", "--as", "boss"])).out);
  expect(groups).toEqual([{ name: "team", masterId: "boss", members: ["boss"] }]);
});

test("slave register joins the group; send → inbox → read advances cursor", async () => {
  const { run } = harness();
  await run(["register", "--as", "boss", "--group", "team", "--master"]);
  await run(["register", "--as", "w", "--group", "team"]);              // slave joins
  await run(["send", "--group", "team", "--text", "hi", "--id", "m1"], "boss");
  const ib = JSON.parse((await run(["inbox"], "w")).out);
  expect(ib[0].group).toBe("team"); expect(ib[0].unread).toBe(1);
  expect((await run(["read", "--group", "team"], "w")).code).toBe(0);
  expect(JSON.parse((await run(["inbox"], "w")).out).length).toBe(0);   // caught up
});

test("register --live posts a live member (autoSpawn=false); plain slave is autoSpawn=true", async () => {
  const db = freshDb();
  const cfg = { turnBudget: 20, inboxPeek: 20, workdirRoot: "/", allowedTools: ["Read"], envDenylist: ["PATH"], maxConcurrentSlaves: 4, spawnRetries: 2, spawnTimeoutMs: 1000, pokeFallbackMs: 30000, claudeBin: "claude", serverUrl: "http://x", permissionMode: "" };
  const orch = new Orchestrator(db, cfg as any, new FakeSpawnWorker(), new TestClock());
  const app = buildApp({ db, cfg: cfg as any, orchestrator: orch, sse: new Sse(), now: () => 1 });
  const cards: any[] = [];
  const fetchImpl = async (req: Request) => {
    if (req.method === "POST" && new URL(req.url).pathname === "/agents") cards.push(await req.clone().json());
    return app(req);
  };
  await main(["register", "--as", "p1", "--group", "team", "--live"], { SQUAD_SERVER_URL: "http://x", SQUAD_AGENT_ID: "p1" }, fetchImpl, () => {});
  await main(["register", "--as", "w", "--group", "team"], { SQUAD_SERVER_URL: "http://x", SQUAD_AGENT_ID: "w" }, fetchImpl, () => {});
  expect(cards[0].autoSpawn).toBe(false); // --live
  expect(cards[1].autoSpawn).toBe(true);  // plain slave
});

test("spawn invokes the launcher with repo/group/as", async () => {
  const { run, spawns } = harness();
  await run(["register", "--as", "boss", "--group", "team", "--master"]);
  const r = await run(["spawn", "--repo", "/repos/x", "--group", "team", "--as", "worker1"]);
  expect(r.code).toBe(0);
  expect(spawns).toEqual([{ repo: "/repos/x", group: "team", as: "worker1" }]);
});

test("brief prints a ready-to-embed subagent brief", async () => {
  const { run } = harness();
  const r = await run(["brief", "--group", "team", "--as", "scout"]);
  expect(r.out).toContain("squad register --as scout --group team");
  expect(r.out).toContain("squad read --group team");
});

test("rename --to changes the caller's id (boss → main-ct), incl mastership", async () => {
  const { run } = harness();
  await run(["register", "--as", "boss", "--group", "ops", "--master"]);
  const r = await run(["rename", "--to", "main-ct"], "boss");
  expect(r.code).toBe(0);
  const groups = JSON.parse((await run(["groups", "--as", "main-ct"])).out);
  expect(groups).toEqual([{ name: "ops", masterId: "main-ct", members: ["main-ct"] }]);
});

test("read --group nonexistent returns code 1 (not silent [])", async () => {
  const { run } = harness();
  await run(["register", "--as", "alice", "--group", "myteam", "--master"]);
  const r = await run(["read", "--group", "nonexistent"], "alice");
  expect(r.code).toBe(1);
});

test("read --group with member but no unread returns code 0 and empty array", async () => {
  const { run } = harness();
  await run(["register", "--as", "boss", "--group", "team", "--master"]);
  await run(["register", "--as", "w", "--group", "team"]);
  // no messages sent — w is a member but inbox is empty
  const r = await run(["read", "--group", "team"], "w");
  expect(r.code).toBe(0);
  expect(r.out).toBe("[]");
});
