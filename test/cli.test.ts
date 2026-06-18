import { test, expect } from "bun:test";
import { freshDb } from "./helpers.ts";
import { Sse } from "../src/sse.ts";
import { buildApp } from "../src/http.ts";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { main, installAccountMcp, uninstallAccountMcp } from "../cli/squad.ts";

function harness() {
  const db = freshDb();
  const cfg = { turnBudget: 20, inboxPeek: 20, workdirRoot: "/", allowedTools: ["Read"], envDenylist: ["PATH"] };
  const app = buildApp({ db, cfg: cfg as any, sse: new Sse(), now: () => 1 });
  const run = (argv: string[], as?: string) =>
    main(argv, { SQUAD_SERVER_URL: "http://x", ...(as ? { SQUAD_AGENT_ID: as } : {}) }, (req) => app(req));
  return { run };
}
const J = async (p: Promise<{ out: string }>): Promise<any> => JSON.parse((await p).out);

test("room create seats the caller as master; room ls lists it", async () => {
  const { run } = harness();
  expect((await run(["room", "create", "team"], "boss")).code).toBe(0);
  expect(await J(run(["room", "ls"], "boss"))).toEqual([{ name: "team", masterId: "boss", members: ["boss"] }]);
});

test("member add joins; msg send → inbox → read advances cursor", async () => {
  const { run } = harness();
  await run(["room", "create", "team"], "boss");
  await run(["member", "add", "w", "team"], "boss");
  await run(["msg", "send", "team", "hi", "--id", "m1"], "boss");
  const ib = await J(run(["msg", "inbox"], "w"));
  expect(ib[0].group).toBe("team"); expect(ib[0].unread).toBe(1);
  expect((await run(["msg", "read", "team"], "w")).code).toBe(0);
  expect((await J(run(["msg", "inbox"], "w"))).length).toBe(0);   // caught up
});

test("member add --live → autoSpawn false; plain → true", async () => {
  const db = freshDb();
  const cfg = { turnBudget: 20, inboxPeek: 20, workdirRoot: "/", allowedTools: ["Read"], envDenylist: ["PATH"] };
  const app = buildApp({ db, cfg: cfg as any, sse: new Sse(), now: () => 1 });
  const cards: any[] = [];
  const fetchImpl = async (req: Request) => {
    if (req.method === "POST" && new URL(req.url).pathname === "/agents") cards.push(await req.clone().json());
    return app(req);
  };
  await main(["member", "add", "p1", "team", "--live"], { SQUAD_SERVER_URL: "http://x", SQUAD_AGENT_ID: "x" }, fetchImpl);
  await main(["member", "add", "w", "team"], { SQUAD_SERVER_URL: "http://x", SQUAD_AGENT_ID: "x" }, fetchImpl);
  expect(cards.find((c) => c.id === "p1").autoSpawn).toBe(false); // --live
  expect(cards.find((c) => c.id === "w").autoSpawn).toBe(true);   // plain
});

test("member rename changes the id everywhere incl mastership", async () => {
  const { run } = harness();
  await run(["room", "create", "ops"], "boss");
  expect((await run(["member", "rename", "boss", "main-ct"])).code).toBe(0);
  expect(await J(run(["room", "ls"], "main-ct"))).toEqual([{ name: "ops", masterId: "main-ct", members: ["main-ct"] }]);
});

test("msg read nonexistent returns code 1", async () => {
  const { run } = harness();
  await run(["room", "create", "myteam"], "alice");
  expect((await run(["msg", "read", "nonexistent"], "alice")).code).toBe(1);
});

test("msg read member-but-no-unread returns code 0 and []", async () => {
  const { run } = harness();
  await run(["room", "create", "team"], "boss");
  await run(["member", "add", "w", "team"], "boss");
  const r = await run(["msg", "read", "team"], "w");
  expect(r.code).toBe(0); expect(r.out).toBe("[]");
});

test("room set changes the master; member rm + room rm via DELETE", async () => {
  const { run } = harness();
  await run(["room", "create", "team"], "boss");
  await run(["member", "add", "w", "team"], "boss");
  await run(["room", "set", "team", "w"], "boss");
  expect((await J(run(["room", "get", "team"], "boss"))).masterId).toBe("w");
  expect((await run(["member", "rm", "w", "team"], "boss")).code).toBe(0);
  expect((await J(run(["room", "get", "team"], "boss"))).members).toEqual(["boss"]);
  expect((await run(["room", "rm", "team"], "boss")).code).toBe(0);
  expect(await J(run(["room", "ls"], "boss"))).toEqual([]);
});

test("installAccountMcp: idempotent RMW of ~/.claude.json with the ${SQUAD_AGENT_ID} header; uninstall removes it", () => {
  const root = mkdtempSync(`${tmpdir()}/squad-mcp-`);
  // fresh (no file) → creates it
  installAccountMcp("http://127.0.0.1:4319", root);
  let j = JSON.parse(readFileSync(`${root}/.claude.json`, "utf8"));
  expect(j.mcpServers.squad).toEqual({ type: "sse", url: "http://127.0.0.1:4319/mcp/sse", headers: { "X-Squad-Agent": "${SQUAD_AGENT_ID}" } });
  // preserves other keys + idempotent
  writeFileSync(`${root}/.claude.json`, JSON.stringify({ theme: "dark", mcpServers: { other: { type: "stdio" } } }));
  installAccountMcp("http://127.0.0.1:4319", root);
  j = JSON.parse(readFileSync(`${root}/.claude.json`, "utf8"));
  expect(j.theme).toBe("dark");
  expect(j.mcpServers.other).toEqual({ type: "stdio" });
  expect(j.mcpServers.squad.type).toBe("sse");
  uninstallAccountMcp(root);
  j = JSON.parse(readFileSync(`${root}/.claude.json`, "utf8"));
  expect(j.mcpServers.squad).toBeUndefined();
  expect(j.mcpServers.other).toEqual({ type: "stdio" });   // untouched
  rmSync(root, { recursive: true, force: true });
});
