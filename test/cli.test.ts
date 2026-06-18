import { test, expect } from "bun:test";
import { freshDb, FakeSpawnWorker, TestClock } from "./helpers.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import { Sse } from "../src/sse.ts";
import { buildApp } from "../src/http.ts";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, lstatSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { main, agentClaudeJson, attachScript, ensureAgentConfig, ensureSession, installAccountMcp, uninstallAccountMcp, type UpReq, type DownReq } from "../cli/squad.ts";

function harness() {
  const db = freshDb();
  const cfg = { turnBudget: 20, inboxPeek: 20, workdirRoot: "/", allowedTools: ["Read"], envDenylist: ["PATH"], maxConcurrentSlaves: 4, spawnRetries: 2, spawnTimeoutMs: 1000, pokeFallbackMs: 30000, claudeBin: "claude", serverUrl: "http://x", permissionMode: "" };
  const orch = new Orchestrator(db, cfg as any, new FakeSpawnWorker(), new TestClock());
  const app = buildApp({ db, cfg: cfg as any, orchestrator: orch, sse: new Sse(), now: () => 1 });
  const ups: UpReq[] = [];
  const downs: DownReq[] = [];
  const run = (argv: string[], as?: string) =>
    main(argv, { SQUAD_SERVER_URL: "http://x", ...(as ? { SQUAD_AGENT_ID: as } : {}) }, (req) => app(req), (r) => { ups.push(r); }, (r) => { downs.push(r); });
  return { run, ups, downs };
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
  const cfg = { turnBudget: 20, inboxPeek: 20, workdirRoot: "/", allowedTools: ["Read"], envDenylist: ["PATH"], maxConcurrentSlaves: 4, spawnRetries: 2, spawnTimeoutMs: 1000, pokeFallbackMs: 30000, claudeBin: "claude", serverUrl: "http://x", permissionMode: "" };
  const orch = new Orchestrator(db, cfg as any, new FakeSpawnWorker(), new TestClock());
  const app = buildApp({ db, cfg: cfg as any, orchestrator: orch, sse: new Sse(), now: () => 1 });
  const cards: any[] = [];
  const fetchImpl = async (req: Request) => {
    if (req.method === "POST" && new URL(req.url).pathname === "/agents") cards.push(await req.clone().json());
    return app(req);
  };
  await main(["member", "add", "p1", "team", "--live"], { SQUAD_SERVER_URL: "http://x", SQUAD_AGENT_ID: "x" }, fetchImpl, () => {}, () => {});
  await main(["member", "add", "w", "team"], { SQUAD_SERVER_URL: "http://x", SQUAD_AGENT_ID: "x" }, fetchImpl, () => {}, () => {});
  expect(cards.find((c) => c.id === "p1").autoSpawn).toBe(false); // --live
  expect(cards.find((c) => c.id === "w").autoSpawn).toBe(true);   // plain
});

test("up launches a tmux slave (live brief) and seats it", async () => {
  const { run, ups } = harness();
  await run(["room", "create", "drill"], "boss");
  const r = await run(["up", "p1", "drill", "--repo", "/repos/x"], "boss");
  expect(r.code).toBe(0);
  const u = ups[0]!;
  expect(u.as).toBe("p1"); expect(u.group).toBe("drill"); expect(u.cwd).toBe("/repos/x");
  expect(u.master).toBe(false); expect(u.headless).toBe(false);
  expect(u.brief).toContain("join"); expect(u.brief).toContain("next_message");
  expect((await J(run(["room", "get", "drill"], "boss"))).members.sort()).toEqual(["boss", "p1"]);
});

test("up --master seats the id as master with the master brief", async () => {
  const { run, ups } = harness();
  const r = await run(["up", "cmd", "drill", "--master"], "boss");   // caller boss, target cmd
  expect(r.code).toBe(0);
  const u = ups[0]!;
  expect(u.as).toBe("cmd"); expect(u.master).toBe(true);
  expect(u.brief).toContain("MASTER");
  expect(u.brief).not.toContain("Call the join tool");
  expect((await J(run(["room", "get", "drill"], "boss"))).masterId).toBe("cmd");
});

test("up --headless uses the headless CLI brief", async () => {
  const { run, ups } = harness();
  await run(["room", "create", "team"], "boss");
  const r = await run(["up", "worker1", "team", "--headless", "--repo", "/repos/x"], "boss");
  expect(r.code).toBe(0);
  expect(ups[0]!.headless).toBe(true);
  expect(ups[0]!.brief).toContain("squad member add worker1 team");
  expect(ups[0]!.brief).toContain("squad msg send");
});

test("up without id/room is a usage error", async () => {
  const { run, ups } = harness();
  expect((await run(["up", "p1"], "boss")).code).toBe(1);
  expect(ups.length).toBe(0);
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

test("down invokes the down driver and --rm removes membership", async () => {
  const { run, downs } = harness();
  await run(["room", "create", "team"], "boss");
  await run(["member", "add", "w", "team"], "boss");
  expect((await run(["down", "w", "team", "--rm"], "boss")).code).toBe(0);
  expect(downs[0]!.as).toBe("w"); expect(downs[0]!.rm).toBe(true);
  expect((await J(run(["room", "get", "team"], "boss"))).members).toEqual(["boss"]);
});

// ---- lean agent config + session (no plugins/hooks; resumable) ----

test("agentClaudeJson: carries OAuth, drops plugins, trusts cwd, skips onboarding", () => {
  const j = agentClaudeJson({ oauthAccount: { accountUuid: "x" }, theme: "light", enabledPlugins: { "a@b": true } }, "/repos/x");
  expect(j.oauthAccount).toEqual({ accountUuid: "x" });
  expect((j as any).enabledPlugins).toBeUndefined();
  expect(j.hasCompletedOnboarding).toBe(true);
  expect(j.projects["/repos/x"]!.hasTrustDialogAccepted).toBe(true);
});

test("attachScript: quotes expansions, lean dir, session flag, omits when null", () => {
  const base = { as: "p1", group: "drill", cwd: "/repos/my proj", serverUrl: "http://x", brief: "b" };
  const s = attachScript(base, "/cfg/p1.mcp.json", "/h/agent-config/p1", "--resume SID");
  expect(s).toContain('cd "/repos/my proj"');
  expect(s).toContain('export CLAUDE_CONFIG_DIR="/h/agent-config/p1"');
  expect(s).toContain('exec claude -n "p1" --resume SID --strict-mcp-config --mcp-config "/cfg/p1.mcp.json"');
  const bare = attachScript(base, "/cfg/p1.mcp.json", null);
  expect(bare).not.toContain("CLAUDE_CONFIG_DIR");
  expect(bare).toContain('exec claude -n "p1" --strict-mcp-config');   // name set, no session flag
});

test("ensureSession: new → --session-id, second → --resume, --fresh → new id", () => {
  const root = mkdtempSync(`${tmpdir()}/squad-sess-`);
  const home = { dir: root };
  const a = ensureSession(home, "p1");
  expect(a.flag.startsWith("--session-id ")).toBe(true);
  const b = ensureSession(home, "p1");
  expect(b.flag).toBe(`--resume ${a.sid}`);
  const c = ensureSession(home, "p1", true);
  expect(c.flag.startsWith("--session-id ")).toBe(true);
  expect(c.sid).not.toBe(a.sid);
  rmSync(root, { recursive: true, force: true });
});

test("ensureSession: blank/corrupt session file → fresh --session-id, never argless --resume", () => {
  const root = mkdtempSync(`${tmpdir()}/squad-sess-`);
  const home = { dir: root };
  mkdirSync(`${root}/sessions`, { recursive: true });
  writeFileSync(`${root}/sessions/p1`, "  \n");   // blank → must NOT yield `--resume ` with no id
  const r = ensureSession(home, "p1");
  expect(r.flag.startsWith("--session-id ")).toBe(true);
  expect(r.sid.length).toBeGreaterThan(0);
  expect(r.flag).not.toBe("--resume ");
  rmSync(root, { recursive: true, force: true });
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

test("ensureAgentConfig: builds a lean dir from a fake user home; null when absent", () => {
  const root = mkdtempSync(`${tmpdir()}/squad-cfg-`);
  const userHome = `${root}/uh`, home = { dir: `${root}/sq` };
  expect(ensureAgentConfig(home, "p1", "/repos/x", userHome)).toBeNull();
  mkdirSync(`${userHome}/.claude`, { recursive: true });
  writeFileSync(`${userHome}/.claude/.credentials.json`, "{}");
  writeFileSync(`${userHome}/.claude.json`, JSON.stringify({ oauthAccount: { accountUuid: "u" }, theme: "dark" }));
  const dir = ensureAgentConfig(home, "p1", "/repos/x", userHome)!;
  expect(dir).toBe(`${home.dir}/agent-config/p1`);
  expect(JSON.parse(readFileSync(`${dir}/settings.json`, "utf8"))).toEqual({ enabledPlugins: {} });
  expect(JSON.parse(readFileSync(`${dir}/.claude.json`, "utf8")).oauthAccount).toEqual({ accountUuid: "u" });
  expect(lstatSync(`${dir}/.credentials.json`).isSymbolicLink()).toBe(true);
  rmSync(root, { recursive: true, force: true });
});
