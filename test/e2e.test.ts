import { test, expect } from "bun:test";
import { freshDb, FakeSpawnWorker, TestClock } from "./helpers.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import { Sse } from "../src/sse.ts";
import { buildApp } from "../src/http.ts";
import { randomUUID } from "node:crypto";

test("company→platoon→squad: order refines down, report aggregates up (cross-group wake)", async () => {
  const db = freshDb();
  const cfg = { turnBudget: 50, inboxPeek: 20, workdirRoot: "/work", allowedTools: ["Read"], envDenylist: ["PATH"], maxConcurrentSlaves: 4, spawnRetries: 2, spawnTimeoutMs: 1000, pokeFallbackMs: 30000, claudeBin: "claude", serverUrl: "http://x", permissionMode: "" };
  const worker = new FakeSpawnWorker();
  const sse = new Sse();
  const orch = new Orchestrator(db, cfg as any, worker, new TestClock());
  const app = buildApp({ db, cfg: cfg as any, orchestrator: orch, sse, now: () => 1 });

  const api = (method: string, path: string, as: string, body?: unknown) =>
    app(new Request("http://x" + path, { method, headers: { "X-Squad-Agent": as, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
  const reg = (id: string, autoSpawn: boolean) => api("POST", "/agents", id, { id, name: id, spawn: { mode: "resumable", cwd: `/work/${id}` }, autoSpawn });
  const text = (m: any) => (m.content?.text ?? "");

  // Org: boss(master of company) ; plt1 is a slave in company AND master of platoon1 ; sqd is a slave in platoon1
  await reg("boss", false); await reg("plt1", true); await reg("sqd", true);
  await api("POST", "/groups", "boss", { name: "company", master: true });
  await api("POST", "/groups/company/join", "plt1");
  await api("POST", "/groups", "plt1", { name: "platoon1", master: true });
  await api("POST", "/groups/platoon1/join", "sqd");

  // Fake agents: plt1 refines company orders down to platoon1, and aggregates platoon1 reports up to company.
  // sqd executes platoon1 orders and reports back.
  worker.onRun = async (input) => {
    const id = input.env.SQUAD_AGENT_ID!;
    const inbox = await (await api("GET", "/inbox", id)).json() as any[];
    for (const e of inbox) {
      await api("POST", "/cursors", id, { group: e.group, lastSeq: e.latestSeq });
      const last = e.peek[e.peek.length - 1];
      if (id === "plt1" && e.group === "company") {
        await api("POST", "/groups/platoon1/messages", "plt1", { id: randomUUID(), text: `refined: ${text(last)}` });
      } else if (id === "plt1" && e.group === "platoon1") {
        await api("POST", "/groups/company/messages", "plt1", { id: randomUUID(), text: `report up: ${text(last)}` });
      } else if (id === "sqd" && e.group === "platoon1") {
        await api("POST", "/groups/platoon1/messages", "sqd", { id: randomUUID(), text: `done: ${text(last)}` });
      }
    }
    return { exitCode: 0, sessionId: input.sessionId ?? input.uuid, pid: 1, stdout: "{}", stderr: "", timedOut: false };
  };

  // Boss issues one order at the top.
  await api("POST", "/groups/company/messages", "boss", { id: "order1", text: "take the hill" });
  await orch.idle();

  // platoon1 saw a refined order, sqd executed it
  const platoonMsgs = await (await api("GET", "/groups/platoon1/messages?since=0", "plt1")).json() as any[];
  expect(platoonMsgs.map(text)).toContain("refined: take the hill");
  expect(platoonMsgs.map(text)).toContain("done: refined: take the hill");

  // boss received an aggregated report back up the chain
  const companyMsgs = await (await api("GET", "/groups/company/messages?since=0", "boss")).json() as any[];
  expect(companyMsgs.some((m) => text(m).startsWith("report up:"))).toBe(true);
});
