import { test, expect } from "bun:test";
import { openDb } from "../src/db.ts";
import { Sse } from "../src/sse.ts";
import { makeTools, mcpMount, BunSseTransport } from "../src/mcp.ts";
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

test("BunSseTransport emits periodic keep-alive comments so the stream never idles out", async () => {
  const t = new BunSseTransport("/mcp/messages", 5); // 5ms keep-alive for the test
  const reader = t.readable.getReader();
  const dec = new TextDecoder();
  const first = dec.decode((await reader.read()).value);      // handshake frame
  expect(first).toContain("event: endpoint");
  let buf = "";
  for (let i = 0; i < 3; i++) buf += dec.decode((await reader.read()).value);
  expect(buf).toContain(": keep-alive");                       // SSE comment keeps it warm
  await reader.cancel();
});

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

test("mcpMount GET /mcp/sse opens an ANONYMOUS stream when no X-Squad-Agent (account-wide, normal session)", async () => {
  const { db, cfg, sse } = fx();
  const handle = mcpMount({ db, cfg, sse, orch: { enqueue() {}, armFallback() {} } as any, now: () => 1 });
  const res = await handle(new Request("http://x/mcp/sse", { method: "GET" }));
  expect(res.status).toBe(200);   // NOT 401 — claude shows the server connected, not failed
  expect(res.headers.get("content-type")).toBe("text/event-stream");
});

test("mcpMount GET /mcp/sse with identity opens an SSE stream + endpoint event", async () => {
  const { db, cfg, sse } = fx();
  const handle = mcpMount({ db, cfg, sse, orch: { enqueue() {}, armFallback() {} } as any, now: () => 1 });
  const res = await handle(new Request("http://x/mcp/sse", { method: "GET", headers: { "x-squad-agent": "boss" } }));
  expect(res.ok).toBe(true);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  const reader = res.body!.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  expect(first).toContain("event: endpoint");
  expect(first).toContain("/mcp/messages?sessionId=");
  await reader.cancel();
});

test("duplex: order flows down to slave, reply flows up to master, neither sees its own", async () => {
  const { tools, join } = fx();
  join("p1");
  const bossParked = tools.next_message({ agentId: "boss" });     // master parks
  const p1Parked = tools.next_message({ agentId: "p1" });         // slave parks
  tools.send({ agentId: "boss", group: "team", text: "do X" });   // order down
  const p1Got = await p1Parked;
  expect(p1Got.messages.map((m: any) => m.content.text)).toEqual(["do X"]);
  tools.send({ agentId: "p1", group: "team", text: "done" });     // reply up
  const bossGot = await bossParked;
  expect(bossGot.messages.map((m: any) => m.content.text)).toEqual(["done"]); // NOT boss's own "do X"
});
