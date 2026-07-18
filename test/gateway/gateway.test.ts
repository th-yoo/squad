// test/gateway/gateway.test.ts
import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb } from "../helpers.ts";
import { buildApp } from "../../src/http.ts";
import { makeSquadClient } from "../../src/gateway/squadClient.ts";
import { parseGatewayConfig } from "../../src/gateway/config.ts";
import { createGateway } from "../../src/gateway/index.ts";
import type { Run } from "../../src/pty.ts";
import type { InboundMsg, SlackPort } from "../../src/gateway/slack.ts";

function fakeSlack() {
  const posts: Array<{ channel: string; text: string }> = [];
  const updates: Array<{ channel: string; ts: string; text: string }> = [];
  let n = 0;
  const port: SlackPort = {
    async start() {},
    async post(channel, text) { posts.push({ channel, text }); return String(++n); },
    async update(channel, ts, text) { updates.push({ channel, ts, text }); },
    onMessage() {},
    async ensureChannel(name) { return `C-${name}`; },
  };
  return { port, posts, updates };
}

function harness(opts: { tmuxHasSession?: boolean; promptAfterPolls?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gw-int-"));
  const transcript = join(dir, "t.jsonl");
  writeFileSync(transcript, "");
  const db = freshDb();
  const app = buildApp({ db, cfg: { inboxPeek: 20 }, now: () => 1 });
  const squad = makeSquadClient("http://x", "yoo", (req) => app(req));
  const slack = fakeSlack();
  const tmuxCalls: string[][] = [];
  let sessionUp = opts.tmuxHasSession ?? false;
  let capturePaneCalls = 0;
  const run: Run = (args) => {
    tmuxCalls.push(args);
    if (args[0] === "has-session") return { stdout: "", exitCode: sessionUp ? 0 : 1 };
    if (args[0] === "new-session") { sessionUp = true; return { stdout: "", exitCode: 0 }; }
    // improbable pane id: squad's deliverRoom (inside buildApp msg.send) runs a REAL tmux
    // liveness probe against it — a low id like %9 could hit a genuine pane on a dev machine.
    if (args[0] === "list-panes") return { stdout: "%99999\n", exitCode: 0 };
    if (args[0] === "capture-pane") {
      capturePaneCalls++;
      // promptAfterPolls simulates a claude TUI that takes a few polls to reach its ❯ prompt —
      // gives concurrency tests a deterministic warm-up window (default 0 = current behavior).
      if (capturePaneCalls <= (opts.promptAfterPolls ?? 0)) return { stdout: "starting…\n", exitCode: 0 };
      return { stdout: "welcome\n❯ \n", exitCode: 0 };
    }
    return { stdout: "", exitCode: 1 };
  };
  const cfg = parseGatewayConfig(JSON.stringify({
    allowUsers: ["U1"],
    channels: { "cc-proj": { room: "proj", workdir: "/w/proj" } },
  }), "/Users/u");
  let stateRaw: string | null = null;
  const gw = createGateway({
    cfg, slack: slack.port, squad, run,
    loadStateRaw: () => stateRaw, saveStateRaw: (r) => { stateRaw = r; },
    sleep: async () => {}, pollMs: 1000, promptTimeoutMs: 1000,
  });
  const hook = (body: unknown) => gw.hookApp(new Request("http://x/hook", { method: "POST", body: JSON.stringify(body) }));
  return { gw, hook, transcript, slack, app, tmuxCalls, getState: () => stateRaw };
}

const inbound = (text: string, user = "U1", channelName = "cc-proj"): InboundMsg =>
  ({ channelName, user, text });

test("inbound Slack message spawns tmux+claude, seats it in squad, and delivers the text", async () => {
  const { gw, app, tmuxCalls } = harness();
  await gw.handleInbound(inbound("run the tests"));
  // spawned detached in the mapped workdir
  expect(tmuxCalls[tmuxCalls.findIndex((c) => c[0] === "new-session")]!)
    .toEqual(["new-session", "-d", "-s", "proj", "-c", "/w/proj", "claude"]);
  // squad has the pane member and the message from yoo
  const members = (await (await app(new Request("http://x/groups/proj/members"))).json()) as any[];
  expect(members.find((m: any) => m.agentId === "proj-agent")?.pane).toBe("%99999");
  const msgs = (await (await app(new Request("http://x/groups/proj/messages?since=0"))).json()) as any[];
  expect(msgs.map((m: any) => [m.senderId, m.content.text])).toEqual([["yoo", "run the tests"]]);
});

test("inbound from non-allowlisted user, unmapped channel, or message subtype is dropped", async () => {
  const { gw, app } = harness();
  await gw.handleInbound(inbound("hi", "U_EVIL"));
  await gw.handleInbound(inbound("hi", "U1", "random-channel"));
  await gw.handleInbound({ ...inbound("hi"), subtype: "message_changed" }); // edit events must not re-inject
  await gw.handleInbound({ ...inbound("hi"), bot_id: "B1" });
  const r = await app(new Request("http://x/groups/proj/messages?since=0"));
  expect(r.status).toBe(404); // room never created
});

test("existing unregistered tmux session is adopted — no new-session, no kill-session", async () => {
  const { gw, app, tmuxCalls } = harness({ tmuxHasSession: true });
  await gw.handleInbound(inbound("hello"));
  expect(tmuxCalls.some((c) => c[0] === "new-session")).toBe(false);
  expect(tmuxCalls.some((c) => c[0] === "kill-session")).toBe(false);
  const members = (await (await app(new Request("http://x/groups/proj/members"))).json()) as any[];
  expect(members.find((m: any) => m.agentId === "proj-agent")?.pane).toBe("%99999");
  const msgs = (await (await app(new Request("http://x/groups/proj/messages?since=0"))).json()) as any[];
  expect(msgs.map((m: any) => m.content.text)).toEqual(["hello"]);
});

test("SessionStart binds at EOF; appended turns are mirrored on pump; Stop resets the tool batch", async () => {
  const { gw, hook, transcript, slack } = harness();
  writeFileSync(transcript, `{"type":"assistant","message":{"content":[{"type":"text","text":"OLD HISTORY"}]}}\n`);
  await hook({ hook_event_name: "SessionStart", session_id: "s1", transcript_path: transcript, cwd: "/w/proj" });
  await gw.pumpAll();
  expect(slack.posts).toEqual([]); // history not replayed
  appendFileSync(transcript,
    `{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"description":"Run tests"}}]}}\n` +
    `{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"/w/proj/a.ts"}}]}}\n` +
    `{"type":"assistant","message":{"content":[{"type":"text","text":"All green."}]}}\n`);
  await gw.pumpAll();
  // one tool message posted then updated in place, then the text
  expect(slack.posts.map((p) => p.text)).toEqual(["⚡ Bash: Run tests", "All green."]);
  expect(slack.updates.map((u) => u.text)).toEqual(["⚡ Bash: Run tests\n⚡ Edit: /w/proj/a.ts"]);
  await hook({ hook_event_name: "Stop", session_id: "s1" });
  appendFileSync(transcript, `{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read","input":{"file_path":"/x"}}]}}\n`);
  await gw.pumpAll();
  expect(slack.posts.map((p) => p.text)).toEqual(["⚡ Bash: Run tests", "All green.", "⚡ Read: /x"]); // fresh batch
});

test("SessionStart with unmapped cwd is ignored", async () => {
  const { gw, hook, transcript, slack } = harness();
  await hook({ hook_event_name: "SessionStart", session_id: "sX", transcript_path: transcript, cwd: "/elsewhere" });
  appendFileSync(transcript, `{"type":"assistant","message":{"content":[{"type":"text","text":"invisible"}]}}\n`);
  await gw.pumpAll();
  expect(slack.posts).toEqual([]);
});

test("Notification posts 🔔 + pane snapshot", async () => {
  const { gw, hook, transcript, slack } = harness({ tmuxHasSession: true });
  await hook({ hook_event_name: "SessionStart", session_id: "s1", transcript_path: transcript, cwd: "/w/proj" });
  await hook({ hook_event_name: "Notification", session_id: "s1", message: "Claude needs your permission to use Bash" });
  expect(slack.posts.length).toBe(1);
  expect(slack.posts[0]!.text).toContain("🔔 Claude needs your permission to use Bash");
  expect(slack.posts[0]!.text).toContain("```");
  expect(slack.posts[0]!.text).toContain("❯");
});

test("Slack failure does not advance the offset — the turn is retried on the next pump", async () => {
  const { gw, hook, transcript, slack } = harness();
  await hook({ hook_event_name: "SessionStart", session_id: "s1", transcript_path: transcript, cwd: "/w/proj" });
  appendFileSync(transcript, `{"type":"assistant","message":{"content":[{"type":"text","text":"retry me"}]}}\n`);
  const realPost = slack.port.post.bind(slack.port);
  let failOnce = true;
  slack.port.post = async (c, t) => { if (failOnce) { failOnce = false; throw new Error("ratelimited"); } return realPost(c, t); };
  await gw.pumpAll();                                    // failure is swallowed per-binding
  expect(slack.posts).toEqual([]);
  await gw.pumpAll();                                    // offset untouched → re-read and posted
  expect(slack.posts.map((p) => p.text)).toEqual(["retry me"]);
});

test("failed Stop pump keeps the tool batch — the retry updates the same ⚡ message, no fragmenting", async () => {
  const { gw, hook, transcript, slack } = harness();
  await hook({ hook_event_name: "SessionStart", session_id: "s1", transcript_path: transcript, cwd: "/w/proj" });
  appendFileSync(transcript, `{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"description":"Run tests"}}]}}\n`);
  await gw.pumpAll(); // ⚡ message posted, toolMsgTs set
  appendFileSync(transcript, `{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"/w/proj/a.ts"}}]}}\n`);
  const realUpdate = slack.port.update.bind(slack.port);
  let failOnce = true;
  slack.port.update = async (c, ts, t) => { if (failOnce) { failOnce = false; throw new Error("blip"); } return realUpdate(c, ts, t); };
  await hook({ hook_event_name: "Stop", session_id: "s1" }); // pump fails mid-flush; batch must survive
  await gw.pumpAll();                                        // retry
  expect(slack.posts.map((p) => p.text)).toEqual(["⚡ Bash: Run tests"]); // still ONE tool message
  expect(slack.updates.map((u) => u.text)).toEqual(["⚡ Bash: Run tests\n⚡ Edit: /w/proj/a.ts"]);
});

test("state survives restart: offset persists so nothing is replayed", async () => {
  const h = harness();
  await h.hook({ hook_event_name: "SessionStart", session_id: "s1", transcript_path: h.transcript, cwd: "/w/proj" });
  appendFileSync(h.transcript, `{"type":"assistant","message":{"content":[{"type":"text","text":"turn one"}]}}\n`);
  await h.gw.pumpAll();
  expect(h.slack.posts.map((p) => p.text)).toEqual(["turn one"]);
  // "restart": new gateway over the same persisted state raw
  const db2 = freshDb();
  const app2 = buildApp({ db: db2, cfg: { inboxPeek: 20 }, now: () => 1 });
  const slack2 = fakeSlack();
  const gw2 = createGateway({
    cfg: parseGatewayConfig(JSON.stringify({ allowUsers: ["U1"], channels: { "cc-proj": { room: "proj", workdir: "/w/proj" } } }), "/Users/u"),
    slack: slack2.port, squad: makeSquadClient("http://x", "yoo", (r) => app2(r)),
    run: () => ({ stdout: "", exitCode: 1 }),
    loadStateRaw: () => h.getState(), saveStateRaw: () => {},
    sleep: async () => {}, pollMs: 1000, promptTimeoutMs: 1000,
  });
  await gw2.pumpAll();
  expect(slack2.posts).toEqual([]); // already-mirrored turn not repeated
});

test("concurrent inbound messages serialize per room — one spawn, ordered delivery", async () => {
  const { gw, app, tmuxCalls } = harness({ promptAfterPolls: 3 });
  const p1 = gw.handleInbound(inbound("first"));
  const p2 = gw.handleInbound(inbound("second")); // arrives mid-warm-up
  await Promise.all([p1, p2]);
  expect(tmuxCalls.filter((c) => c[0] === "new-session").length).toBe(1);
  const msgs = (await (await app(new Request("http://x/groups/proj/messages?since=0"))).json()) as any[];
  expect(msgs.map((m: any) => m.content.text)).toEqual(["first", "second"]);
});

test("concurrent pumps on one session serialize — no duplicate posts", async () => {
  const { gw, hook, transcript, slack } = harness();
  await hook({ hook_event_name: "SessionStart", session_id: "s1", transcript_path: transcript, cwd: "/w/proj" });
  appendFileSync(transcript, `{"type":"assistant","message":{"content":[{"type":"text","text":"only once"}]}}\n`);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const realPost = slack.port.post.bind(slack.port);
  slack.port.post = async (c, t) => { await gate; return realPost(c, t); };
  const p1 = gw.pumpAll();
  const p2 = gw.pumpAll(); // second pass starts while the first is blocked inside slack.post
  release();
  await Promise.all([p1, p2]);
  expect(slack.posts.map((p) => p.text)).toEqual(["only once"]);
});
