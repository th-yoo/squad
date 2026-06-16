import { test, expect } from "bun:test";
import { freshDb, FakeSpawnWorker, TestClock } from "./helpers.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import { Sse } from "../src/sse.ts";
import { buildApp } from "../src/http.ts";
import { main } from "../cli/a2a.ts";

const ADMIN = "ADMIN";
function harness() {
  const db = freshDb();
  const cfg = {
    adminToken: ADMIN, turnBudget: 20, inboxPeek: 20, workdirRoot: "/work",
    allowedTools: ["Read"], envDenylist: ["PATH"], maxConcurrentSlaves: 4,
    spawnRetries: 2, spawnTimeoutMs: 1000, pokeFallbackMs: 30000, claudeBin: "claude", serverUrl: "http://x",
  };
  const orch = new Orchestrator(db, cfg as any, new FakeSpawnWorker(), new TestClock());
  const app = buildApp({ db, cfg: cfg as any, orchestrator: orch, sse: new Sse(), now: () => 1 });
  const fetchImpl = (req: Request) => app(req);
  const run = (argv: string[], env: Record<string, string>) =>
    main(argv, { A2A_SERVER_URL: "http://x", ...env }, fetchImpl);
  return { run };
}

test("admin registers an agent and prints its token", async () => {
  const { run } = harness();
  const r = await run(["register", "--card", JSON.stringify({ id: "w", name: "w", spawn: { mode: "resumable", cwd: "/work/w" }, autoSpawn: true })],
    { A2A_TOKEN: ADMIN });
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out).token).toBeTruthy();
});

test("send then inbox then read advances the cursor", async () => {
  const { run } = harness();
  const reg = await run(["register", "--card", JSON.stringify({ id: "boss", name: "boss", spawn: { mode: "resumable", cwd: "/work/boss" }, autoSpawn: false })], { A2A_TOKEN: ADMIN });
  const bossTok = JSON.parse(reg.out).token;
  const reg2 = await run(["register", "--card", JSON.stringify({ id: "w", name: "w", spawn: { mode: "resumable", cwd: "/work/w" }, autoSpawn: false })], { A2A_TOKEN: ADMIN });
  const wTok = JSON.parse(reg2.out).token;
  const room = JSON.parse((await run(["channel", "create", "--name", "r", "--members", "boss,w"], { A2A_TOKEN: ADMIN })).out);

  await run(["send", "--channel", room.id, "--text", "hello", "--id", "m1"], { A2A_TOKEN: bossTok, A2A_AGENT_ID: "boss" });

  const ib = JSON.parse((await run(["inbox"], { A2A_TOKEN: wTok, A2A_AGENT_ID: "w" })).out);
  expect(ib[0].channelId).toBe(room.id);
  expect(ib[0].unread).toBe(1);

  const rd = await run(["read", "--channel", room.id], { A2A_TOKEN: wTok, A2A_AGENT_ID: "w" });
  expect(rd.code).toBe(0);
  const ib2 = JSON.parse((await run(["inbox"], { A2A_TOKEN: wTok, A2A_AGENT_ID: "w" })).out);
  expect(ib2.length).toBe(0); // cursor advanced; nothing unread
});
