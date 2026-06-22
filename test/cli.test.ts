import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb } from "./helpers.ts";
import { buildApp } from "../src/http.ts";
import { main } from "../cli/squad.ts";

const tmpDir = () => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "squad-goose-"));

// Drive the CLI through the in-process HTTP handler: fetchImpl = the app itself.
function harness() {
  const db = freshDb();
  const app = buildApp({ db, cfg: { inboxPeek: 20 }, now: () => 1 });
  // run a command with identity supplied via SQUAD_AGENT_ID (the me() override path).
  const run = (argv: string[], as?: string) =>
    main(argv, { SQUAD_SERVER_URL: "http://x", ...(as ? { SQUAD_AGENT_ID: as } : {}) }, (req) => app(req));
  // run a command in a tmux pane (no SQUAD_AGENT_ID) — identity resolves via /whoami.
  const runInPane = (argv: string[], pane: string, tmux = "/sock,0,1") =>
    main(argv, { SQUAD_SERVER_URL: "http://x", TMUX_PANE: pane, TMUX: tmux }, (req) => app(req));
  return { db, app, run, runInPane };
}
const J = async (p: Promise<{ out: string }>): Promise<any> => JSON.parse((await p).out);

test("join requires a tmux pane; without $TMUX_PANE it errors", async () => {
  const { run } = harness();
  const r = await run(["join", "alice", "ops"]); // no TMUX_PANE in env
  expect(r.code).toBe(1);
  expect(r.out).toContain("must run inside tmux");
});

test("join <name> <room> registers the pane; whoami then resolves identity", async () => {
  const { runInPane, run } = harness();
  const j = await runInPane(["join", "alice", "ops"], "%1");
  expect(j.code).toBe(0);
  // join is the only identity bootstrap: later pane-based commands resolve to alice.
  const ib = await runInPane(["msg", "inbox"], "%1");
  expect(ib.code).toBe(0);
  expect(JSON.parse(ib.out)).toEqual([]); // member, no unread yet
  // the room now exists and lists alice as a member.
  expect(await J(run(["room", "ls"]))).toEqual([{ name: "ops", members: ["alice"] }]);
});

test("join → msg send → msg read round-trip", async () => {
  // join registers each agent via its pane; identity for the message commands is then
  // supplied via --as/SQUAD_AGENT_ID. (A real send runs pty delivery which probes tmux and,
  // with no live panes, flips the seat offline — so we don't lean on /whoami after a send.)
  const { runInPane, run } = harness();
  await runInPane(["join", "alice", "ops"], "%1");
  await runInPane(["join", "bob", "ops"], "%2");

  // alice sends; bob has it unread.
  expect((await run(["msg", "send", "ops", "hello", "bob"], "alice")).code).toBe(0);
  const ib = await J(run(["msg", "inbox"], "bob"));
  expect(ib).toHaveLength(1);
  expect(ib[0].group).toBe("ops");
  expect(ib[0].unread).toBe(1);

  // bob reads → sees the message and the cursor advances (inbox now empty).
  const read = await run(["msg", "read", "ops"], "bob");
  expect(read.code).toBe(0);
  const msgs = JSON.parse(read.out);
  expect(msgs).toHaveLength(1);
  expect(msgs[0].content.text).toBe("hello bob");
  expect(msgs[0].senderId).toBe("alice");
  expect(await J(run(["msg", "inbox"], "bob"))).toEqual([]); // caught up
});

test("room create / ls / get / rm", async () => {
  const { run } = harness();
  expect((await run(["room", "create", "team"], "boss")).code).toBe(0);
  expect(await J(run(["room", "ls"]))).toEqual([{ name: "team", members: ["boss"] }]);

  const got = await J(run(["room", "get", "team"]));
  expect(got.name).toBe("team");
  expect(got.members).toEqual(["boss"]);
  expect(got.messageCount).toBe(0);

  expect((await run(["room", "rm", "team"], "boss")).code).toBe(0);
  expect(await J(run(["room", "ls"]))).toEqual([]);
});

test("member add / ls / rm", async () => {
  const { run } = harness();
  await run(["room", "create", "team"], "boss");
  expect((await run(["member", "add", "w", "team"], "boss")).code).toBe(0);

  const members = (await J(run(["member", "ls", "team"]))).map((m: any) => m.agentId).sort();
  // member ls excludes nobody (excludeSenderId="") → both boss and w.
  expect(members).toEqual(["boss", "w"]);

  expect((await run(["member", "rm", "w", "team"], "boss")).code).toBe(0);
  expect(await J(run(["room", "get", "team"]))).toMatchObject({ members: ["boss"] });
});

test("member rename runs AS the target id and changes it everywhere", async () => {
  const { run } = harness();
  await run(["room", "create", "ops"], "boss");
  // rename needs no caller identity — it acts on the target id directly.
  expect((await run(["member", "rename", "boss", "captain"])).code).toBe(0);
  expect(await J(run(["room", "ls"]))).toEqual([{ name: "ops", members: ["captain"] }]);
});

test("status hits /health", async () => {
  const { run } = harness();
  const r = await run(["status"]);
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out)).toEqual({ ok: true });
});

test("msg read on a nonexistent room → code 1", async () => {
  const { run } = harness();
  await run(["room", "create", "myteam"], "alice");
  expect((await run(["msg", "read", "nonexistent"], "alice")).code).toBe(1);
});

test("msg read for a member with no unread → code 0 and []", async () => {
  const { run } = harness();
  await run(["room", "create", "team"], "boss");
  await run(["member", "add", "w", "team"], "boss");
  const r = await run(["msg", "read", "team"], "w");
  expect(r.code).toBe(0);
  expect(r.out).toBe("[]");
});

test("commands needing identity report 'no identity' when unresolved", async () => {
  const { run } = harness();
  // no --as, no SQUAD_AGENT_ID, no TMUX_PANE → me() is null.
  for (const argv of [
    ["room", "create", "team"],
    ["room", "rm", "team"],
    ["member", "add", "w", "team"],
    ["member", "rm", "w", "team"],
    ["msg", "send", "team", "hi"],
    ["msg", "read", "team"],
    ["msg", "inbox"],
  ]) {
    const r = await run(argv);
    expect(r.code).toBe(1);
    expect(r.out).toContain("no identity");
  }
});

test("--as overrides identity for a send", async () => {
  const { app, run } = harness();
  await run(["room", "create", "team"], "boss");
  await run(["member", "add", "w", "team"], "boss");
  // identity supplied via --as instead of env; goes through the same in-process app.
  const r = await main(["msg", "send", "--as", "w", "team", "from", "w"],
    { SQUAD_SERVER_URL: "http://x" }, (req) => app(req));
  expect(r.code).toBe(0);
  // boss sees w's message as unread.
  const ib = await J(run(["msg", "inbox"], "boss"));
  expect(ib).toHaveLength(1);
  expect(ib[0].peek[0].content.text).toBe("from w");
  expect(ib[0].peek[0].senderId).toBe("w");
});

test("msg send --to a,b puts the recipient subset (and caller) in the RPC params", async () => {
  const db = freshDb();
  const app = buildApp({ db, cfg: { inboxPeek: 20 }, now: () => 1 });
  // capture the outbound /rpc body by wrapping the in-process app as fetchImpl.
  const sent: any[] = [];
  const spy = async (req: Request): Promise<Response> => {
    if (req.method === "POST" && new URL(req.url).pathname === "/rpc") {
      sent.push(JSON.parse(await req.clone().text()));
    }
    return app(req);
  };
  const r = await main(["msg", "send", "r", "hi", "there", "--to", "a,b"],
    { SQUAD_SERVER_URL: "http://x", SQUAD_AGENT_ID: "boss" }, spy);
  // the send RPC need not succeed (no such room) — we only assert what went on the wire.
  const send = sent.find((b) => b.method === "msg.send")!;
  expect(send).toBeDefined();
  expect(send.params.to).toEqual(["a", "b"]);
  expect(send.params.as).toBe("boss");
  expect(send.params.text).toBe("hi there");
  void r;
});

test("msg send --to trims whitespace around comma-separated recipients", async () => {
  const db = freshDb();
  const app = buildApp({ db, cfg: { inboxPeek: 20 }, now: () => 1 });
  const sent: any[] = [];
  const spy = async (req: Request): Promise<Response> => {
    if (req.method === "POST" && new URL(req.url).pathname === "/rpc") {
      sent.push(JSON.parse(await req.clone().text()));
    }
    return app(req);
  };
  await main(["msg", "send", "r", "hi", "--to", "a, b"],
    { SQUAD_SERVER_URL: "http://x", SQUAD_AGENT_ID: "boss" }, spy);
  const send = sent.find((b) => b.method === "msg.send")!;
  expect(send.params.to).toEqual(["a", "b"]); // " b" trimmed to "b"
});

test("msg send by a non-member → code 1 (server rejects)", async () => {
  const { run } = harness();
  await run(["room", "create", "team"], "boss");
  const r = await run(["msg", "send", "team", "intruder"], "stranger");
  expect(r.code).toBe(1);
  expect(r.out).toContain("not a member");
});

test("unknown command → code 1", async () => {
  const { run } = harness();
  const r = await run(["frobnicate"]);
  expect(r.code).toBe(1);
  expect(r.out).toContain("unknown command");
});

test("join --goose marks the member kind goose (boolean flag, eats no token)", async () => {
  const { db, runInPane } = harness();
  const j = await runInPane(["join", "gus", "ops", "--goose"], "%5");
  expect(j.code).toBe(0);
  const row = db.query("SELECT kind FROM memberships WHERE agent_id=?").get("gus") as { kind: string };
  expect(row.kind).toBe("goose");
});

test("squad goose requires a tmux pane", async () => {
  const { run } = harness();
  const r = await run(["goose", "goosebot", "room1", tmpDir()]); // no TMUX_PANE
  expect(r.code).toBe(1);
  expect(r.out).toContain("must run inside tmux");
});

test("squad goose joins (kind=goose), writes .goosehints, returns exec goose session", async () => {
  const { db, runInPane, run } = harness();
  const dir = tmpDir();
  const r = await runInPane(["goose", "goosebot", "room1", dir], "%3");
  expect(r.code).toBe(0);
  expect(r.exec).toEqual(["goose", "session"]); // wrapper hands the pane to goose
  // room created + goosebot seated as a goose-kind member
  expect(await J(run(["room", "ls"]))).toEqual([{ name: "room1", members: ["goosebot"] }]);
  const row = db.query("SELECT kind FROM memberships WHERE agent_id=?").get("goosebot") as { kind: string };
  expect(row.kind).toBe("goose");
  // parametrized .goosehints
  const hints = readFileSync(join(dir, ".goosehints"), "utf8");
  expect(hints).toContain('member "goosebot" in room "room1"');
  expect(hints).toContain("squad msg send room1");
  expect(hints).toContain("# squad-member:goosebot:room1");
  expect(hints).toContain("No backticks"); // mirrors the 0.10.2 shell-substitution warning
});

test("squad goose honors GOOSE_BIN for the launched binary", async () => {
  const db = freshDb();
  const app = buildApp({ db, cfg: { inboxPeek: 20 }, now: () => 1 });
  const r = await main(["goose", "g", "room1", tmpDir()],
    { SQUAD_SERVER_URL: "http://x", TMUX_PANE: "%4", TMUX: "/s,0,1", GOOSE_BIN: "/opt/goose/bin/goose" },
    (req) => app(req));
  expect(r.code).toBe(0);
  expect(r.exec).toEqual(["/opt/goose/bin/goose", "session"]);
});

test("squad goose --serve sends a goose-acp room.join with endpoint+cwd, no exec", async () => {
  const db = freshDb();
  const app = buildApp({ db, cfg: { inboxPeek: 20 }, now: () => 1 });
  const sent: any[] = [];
  const spy = async (req: Request): Promise<Response> => {
    if (req.method === "POST" && new URL(req.url).pathname === "/rpc") sent.push(JSON.parse(await req.clone().text()));
    return app(req);
  };
  // ACP path needs no TMUX_PANE; the handler can't reach a real serve here, but we assert the wire RPC.
  const r = await main(["goose", "gb", "room1", "/work", "--serve", "http://127.0.0.1:3284"], { SQUAD_SERVER_URL: "http://x" }, spy);
  const join = sent.find((b) => b.method === "room.join")!;
  expect(join.params.kind).toBe("goose-acp");
  expect(join.params.endpoint).toBe("http://127.0.0.1:3284");
  expect(join.params.cwd).toBe("/work");
  expect(join.params.as).toBe("gb");
  expect(r.exec).toBeUndefined(); // --serve does NOT launch goose session
});

test("squad goose is idempotent and never clobbers an existing .goosehints", async () => {
  const { runInPane } = harness();
  const dir = tmpDir();
  writeFileSync(join(dir, ".goosehints"), "# my own hints\nkeep me\n");
  await runInPane(["goose", "goosebot", "room1", dir], "%3");
  const after1 = readFileSync(join(dir, ".goosehints"), "utf8");
  expect(after1).toContain("keep me");                        // user content preserved
  expect(after1).toContain("# squad-member:goosebot:room1");  // squad block appended
  await runInPane(["goose", "goosebot", "room1", dir], "%3"); // re-run
  const after2 = readFileSync(join(dir, ".goosehints"), "utf8");
  expect(after2.match(/# squad-member:goosebot:room1/g)!.length).toBe(1); // no duplicate
});
