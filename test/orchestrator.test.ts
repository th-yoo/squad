import { test, expect } from "bun:test";
import { freshDb, FakeSpawnWorker, TestClock } from "./helpers.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import * as reg from "../src/registry.ts";
import * as ch from "../src/channels.ts";
import * as msg from "../src/messages.ts";
import { randomUUID } from "node:crypto";

const vcfg = { workdirRoot: "/work", allowedTools: ["Read"], envDenylist: ["PATH"], turnBudget: 50 };
const ocfg = { maxConcurrentSlaves: 4, spawnRetries: 2, spawnTimeoutMs: 1000, pokeFallbackMs: 30000, claudeBin: "claude", serverUrl: "http://x" };

function setup(autoSpawn = true) {
  const db = freshDb();
  reg.registerAgent(db, vcfg, { id: "w", name: "w", spawn: { mode: "resumable", cwd: "/work/w" }, autoSpawn });
  reg.registerAgent(db, vcfg, { id: "boss", name: "boss", spawn: { mode: "resumable", cwd: "/work/boss" }, autoSpawn: false });
  const c = ch.createRoom(db, vcfg, "r", ["w", "boss"]);
  return { db, c };
}
const post = (db: any, channelId: string, sender: string) => msg.appendMessage(db, {
  id: randomUUID(), channelId, senderId: sender, role: "agent", kind: "text", content: { text: "hi" }, ts: 1,
});

test("cold autoSpawn agent with unread → one spawn, watermark advances", async () => {
  const { db, c } = setup();
  post(db, c.id, "boss");
  const w = new FakeSpawnWorker();
  const orch = new Orchestrator(db, ocfg, w, new TestClock());
  orch.enqueue("w");
  await orch.idle();
  expect(w.calls.length).toBe(1);
  expect(reg.getDelivered(db, c.id, "w")).toBe(1);                 // committed on success
  expect(db.query("SELECT status FROM spawn_runs").get()).toEqual({ status: "ok" });
});

test("C-1: successful silent slave is NOT re-spawned", async () => {
  const { db, c } = setup();
  post(db, c.id, "boss");
  const w = new FakeSpawnWorker(); // default: exit 0, no messages sent
  const orch = new Orchestrator(db, ocfg, w, new TestClock());
  orch.enqueue("w");
  await orch.idle();
  expect(w.calls.length).toBe(1); // watermark advanced, no loop
});

test("NEW-C-2: message arriving during the run is caught by drain-on-exit", async () => {
  const { db, c } = setup();
  post(db, c.id, "boss"); // seq 1
  const w = new FakeSpawnWorker();
  let first = true;
  w.onRun = (i) => {
    if (first) { first = false; post(db, c.id, "boss"); } // seq 2 arrives mid-run
    return { exitCode: 0, sessionId: i.sessionId ?? i.uuid, pid: 1, stdout: "{}", stderr: "", timedOut: false };
  };
  const orch = new Orchestrator(db, ocfg, w, new TestClock());
  orch.enqueue("w");
  await orch.idle();
  expect(w.calls.length).toBe(2);                 // drain re-spawned for seq 2
  expect(reg.getDelivered(db, c.id, "w")).toBe(2); // fully caught up
});

test("fail → bounded retries → spawn_disabled + system note", async () => {
  const { db, c } = setup();
  post(db, c.id, "boss");
  const w = new FakeSpawnWorker();
  w.onRun = () => ({ exitCode: 1, sessionId: null, pid: 7, stdout: "", stderr: "boom", timedOut: false });
  const orch = new Orchestrator(db, ocfg, w, new TestClock());
  orch.enqueue("w");
  await orch.idle();
  expect(w.calls.length).toBe(3);                          // 1 + spawnRetries(2)
  expect(reg.getAgent(db, "w")!.spawnDisabled).toBe(true);
  const sys = db.query<{ n: number }, []>("SELECT COUNT(*) n FROM messages WHERE role='system'").get()!;
  expect(sys.n).toBeGreaterThan(0);
});

test("DB single-flight: a pre-existing running row blocks a new spawn", async () => {
  const { db, c } = setup();
  post(db, c.id, "boss");
  db.run("INSERT INTO spawn_runs (id, agent_id, status, started_at) VALUES ('r0','w','running',0)");
  const w = new FakeSpawnWorker();
  const orch = new Orchestrator(db, ocfg, w, new TestClock());
  orch.enqueue("w");
  await orch.idle();
  expect(w.calls.length).toBe(0); // unique-index violation → dropped
});

test("fallback timer: fires a spawn; noteAgentActivity cancels it", async () => {
  const { db, c } = setup();
  post(db, c.id, "boss");
  const w = new FakeSpawnWorker();
  const clock = new TestClock();
  const orch = new Orchestrator(db, ocfg, w, clock);

  orch.armFallback("w");
  orch.armFallback("w");                 // coalesced
  expect(clock.pending()).toBe(1);
  orch.noteAgentActivity("w");           // cancel
  clock.fireAll();
  await orch.idle();
  expect(w.calls.length).toBe(0);

  orch.armFallback("w");
  clock.fireAll();                       // fire → enqueue → spawn
  await orch.idle();
  expect(w.calls.length).toBe(1);
});

test("reconcile kills running pids, marks crashed, re-enqueues unread", async () => {
  const { db, c } = setup();
  post(db, c.id, "boss");
  db.run("INSERT INTO spawn_runs (id, agent_id, pid, status, started_at) VALUES ('r0','w',1234,'running',0)");
  const killed: number[] = [];
  const w = new FakeSpawnWorker();
  const orch = new Orchestrator(db, ocfg, w, new TestClock());
  orch.reconcile((pid) => killed.push(pid));
  await orch.idle();
  expect(killed).toEqual([1234]);
  expect(db.query("SELECT status FROM spawn_runs WHERE id='r0'").get()).toEqual({ status: "crashed" });
  expect(w.calls.length).toBe(1); // re-enqueued and ran
});
