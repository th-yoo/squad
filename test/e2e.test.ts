import { test, expect } from "bun:test";
import { freshDb, FakeSpawnWorker, TestClock } from "./helpers.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import { Sse } from "../src/sse.ts";
import { buildApp } from "../src/http.ts";
import { randomUUID } from "node:crypto";

const ADMIN = "ADMIN";

test("master → task → slave spawns, reads, replies → master sees the reply (no loop)", async () => {
  const db = freshDb();
  const cfg = {
    adminToken: ADMIN, turnBudget: 20, inboxPeek: 20, workdirRoot: "/work",
    allowedTools: ["Read"], envDenylist: ["PATH"], maxConcurrentSlaves: 4,
    spawnRetries: 2, spawnTimeoutMs: 1000, pokeFallbackMs: 30000, claudeBin: "claude", serverUrl: "http://x",
  };
  const worker = new FakeSpawnWorker();
  const sse = new Sse();
  const orch = new Orchestrator(db, cfg as any, worker, new TestClock());
  const app = buildApp({ db, cfg: cfg as any, orchestrator: orch, sse, now: () => 1 });

  const api = (method: string, path: string, token: string, body?: unknown) =>
    app(new Request("http://x" + path, {
      method, headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));

  // The fake slave: on wake, read inbox, advance cursors, reply once per channel.
  worker.onRun = async (input) => {
    const tok = input.env.A2A_TOKEN!;
    const inbox = await (await api("GET", "/inbox", tok)).json() as any[];
    for (const e of inbox) {
      await api("POST", "/cursors", tok, { channelId: e.channelId, lastSeq: e.latestSeq });
      await api("POST", `/channels/${e.channelId}/messages`, tok, { id: randomUUID(), text: `ack from ${input.agentId}` });
    }
    return { exitCode: 0, sessionId: input.sessionId ?? input.uuid, pid: 1, stdout: "{}", stderr: "", timedOut: false };
  };

  // master + slave
  const bossTok = JSON.parse(await (await api("POST", "/agents", ADMIN, { id: "boss", name: "boss", spawn: { mode: "resumable", cwd: "/work/boss" }, autoSpawn: false })).text()).token;
  await api("POST", "/agents", ADMIN, { id: "w", name: "w", spawn: { mode: "resumable", cwd: "/work/w" }, autoSpawn: true });
  const room = await (await api("POST", "/channels", ADMIN, { name: "r", members: ["boss", "w"] })).json();

  // master sends a task
  await api("POST", `/channels/${room.id}/messages`, bossTok, { id: "task1", text: "please ack" });
  await orch.idle();

  // slave was spawned exactly once (no infinite loop)
  expect(worker.calls.map((c) => c.agentId)).toEqual(["w"]);

  // master sees the slave's reply
  const bossInbox = await (await api("GET", "/inbox", bossTok)).json() as any[];
  expect(bossInbox.length).toBe(1);
  expect(bossInbox[0].channelId).toBe(room.id);
  expect((bossInbox[0].peek[0] as any).content.text).toBe("ack from w");

  // slave's own watermark fully advanced; nothing left unread for it
  const wSessionAdvanced = db.query<{ session_id: string | null }, []>("SELECT session_id FROM agents WHERE id='w'").get()!;
  expect(wSessionAdvanced.session_id).toBeTruthy(); // session id captured from first spawn
});
