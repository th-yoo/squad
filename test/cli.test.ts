import { test, expect } from "bun:test";
import { freshDb, FakeSpawnWorker, TestClock } from "./helpers.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import { Sse } from "../src/sse.ts";
import { buildApp } from "../src/http.ts";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, lstatSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { main, agentClaudeJson, attachScript, ensureAgentConfig, type SpawnReq, type AttachReq } from "../cli/squad.ts";

function harness() {
  const db = freshDb();
  // workdirRoot "/" (the v2 default) so `squad register` — which sends cwd=process.cwd()
  // (the test runner's dir, NOT under /work) — passes validateAgentCard's cwd check.
  const cfg = { turnBudget: 20, inboxPeek: 20, workdirRoot: "/", allowedTools: ["Read"], envDenylist: ["PATH"], maxConcurrentSlaves: 4, spawnRetries: 2, spawnTimeoutMs: 1000, pokeFallbackMs: 30000, claudeBin: "claude", serverUrl: "http://x", permissionMode: "" };
  const orch = new Orchestrator(db, cfg as any, new FakeSpawnWorker(), new TestClock());
  const app = buildApp({ db, cfg: cfg as any, orchestrator: orch, sse: new Sse(), now: () => 1 });
  const spawns: SpawnReq[] = [];
  const attaches: AttachReq[] = [];
  const run = (argv: string[], as?: string) =>
    main(argv, { SQUAD_SERVER_URL: "http://x", ...(as ? { SQUAD_AGENT_ID: as } : {}) }, (req) => app(req), (r) => { spawns.push(r); }, (r) => { attaches.push(r); });
  return { run, spawns, attaches };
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

test("attach invokes the tmux driver with id/room/cwd and a live-member brief", async () => {
  const { run, attaches } = harness();
  const r = await run(["attach", "p1", "drill", "--cwd", "/repos/x"], "boss");
  expect(r.code).toBe(0);
  expect(attaches.length).toBe(1);
  const a = attaches[0]!;
  expect(a.as).toBe("p1");
  expect(a.group).toBe("drill");
  expect(a.cwd).toBe("/repos/x");
  expect(a.brief).toContain("join");          // live MCP brief, not the headless CLI brief
  expect(a.brief).toContain("next_message");
  expect(a.brief).toContain("drill");
});

test("attach --master seats the id as room master and injects the master brief", async () => {
  const { run, attaches } = harness();
  const r = await run(["attach", "cmd", "drill", "--master"], "boss");   // caller is "boss", target is "cmd"
  expect(r.code).toBe(0);
  expect(attaches.length).toBe(1);
  const a = attaches[0]!;
  expect(a.as).toBe("cmd");
  expect(a.brief).toContain("MASTER");                    // master brief…
  expect(a.brief).not.toContain("Call the join tool");    // …not the slave brief
  // the room is owned by cmd (the target id), not boss (the caller)
  const groups = JSON.parse((await run(["groups", "--as", "cmd"])).out);
  expect(groups).toEqual([{ name: "drill", masterId: "cmd", members: ["cmd"] }]);
});

test("attach without id/room is a usage error", async () => {
  const { run, attaches } = harness();
  const r = await run(["attach", "p1"], "boss");   // missing room
  expect(r.code).toBe(1);
  expect(attaches.length).toBe(0);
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

// ---- lean agent config (no plugins/hooks; shares the user's OAuth) ----

test("agentClaudeJson: carries OAuth, drops plugins, trusts cwd, skips onboarding", () => {
  const j = agentClaudeJson({ oauthAccount: { accountUuid: "x" }, theme: "light",
                              enabledPlugins: { "a@b": true } }, "/repos/x");
  expect(j.oauthAccount).toEqual({ accountUuid: "x" });
  expect((j as any).enabledPlugins).toBeUndefined();              // heavy plugins not carried over
  expect(j.hasCompletedOnboarding).toBe(true);
  expect(j.projects["/repos/x"]!.hasTrustDialogAccepted).toBe(true);
});

test("attachScript: quotes expansions, exports lean dir, omits it when null", () => {
  const base = { as: "p1", group: "drill", cwd: "/repos/my proj", serverUrl: "http://x", brief: "b" };
  const s = attachScript(base, "/cfg/p1.mcp.json", "/h/agent-config/p1");
  expect(s).toContain('cd "/repos/my proj"');                     // quoted → spaces safe
  expect(s).toContain('export CLAUDE_CONFIG_DIR="/h/agent-config/p1"');
  expect(s).toContain('--mcp-config "/cfg/p1.mcp.json"');
  expect(attachScript(base, "/cfg/p1.mcp.json", null)).not.toContain("CLAUDE_CONFIG_DIR");
});

test("ensureAgentConfig: builds a lean dir from a fake user home; null when absent", () => {
  const root = mkdtempSync(`${tmpdir()}/squad-cfg-`);
  const userHome = `${root}/uh`, home = { dir: `${root}/sq` };
  expect(ensureAgentConfig(home, "p1", "/repos/x", userHome)).toBeNull();   // no creds yet
  mkdirSync(`${userHome}/.claude`, { recursive: true });
  writeFileSync(`${userHome}/.claude/.credentials.json`, "{}");
  writeFileSync(`${userHome}/.claude.json`, JSON.stringify({ oauthAccount: { accountUuid: "u" }, theme: "dark" }));
  const dir = ensureAgentConfig(home, "p1", "/repos/x", userHome)!;
  expect(dir).toBe(`${home.dir}/agent-config/p1`);
  expect(JSON.parse(readFileSync(`${dir}/settings.json`, "utf8"))).toEqual({ enabledPlugins: {} });
  const cj = JSON.parse(readFileSync(`${dir}/.claude.json`, "utf8"));
  expect(cj.oauthAccount).toEqual({ accountUuid: "u" });
  expect(cj.enabledPlugins).toBeUndefined();
  expect(lstatSync(`${dir}/.credentials.json`).isSymbolicLink()).toBe(true);
  rmSync(root, { recursive: true, force: true });
});
