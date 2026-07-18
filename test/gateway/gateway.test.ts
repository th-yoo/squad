// test/gateway/gateway.test.ts
import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseGatewayConfig } from "../../src/gateway/config.ts";
import { createGateway } from "../../src/gateway/index.ts";
import type { Run } from "../../src/pty.ts";
import type { InboundMsg, SlackPort } from "../../src/gateway/slack.ts";

function fakeSlack() {
  const posts: Array<{ channel: string; text: string }> = [];
  const updates: Array<{ channel: string; ts: string; text: string }> = [];
  const deletes: string[] = [];
  const reactions: Array<{ ts: string; emoji: string }> = []; // add-log
  const unreactions: Array<{ ts: string; emoji: string }> = []; // remove-log
  const threadPosts: Array<{ imChannel: string; threadTs: string; text: string }> = [];
  const threadUpdates: Array<{ imChannel: string; ts: string; text: string }> = [];
  const statuses: Array<{ imChannel: string; threadTs: string; status: string }> = [];
  const suggested: Array<{ imChannel: string; threadTs: string; prompts: string[] }> = [];
  const titles: Array<{ imChannel: string; threadTs: string; title: string }> = [];
  let asstMsgCb: ((m: any) => void) | undefined;
  let asstStartCb: ((m: any) => void) | undefined;
  let n = 0;
  const port: SlackPort = {
    async start() {},
    async post(channel, text) { posts.push({ channel, text }); return String(++n); },
    async update(channel, ts, text) { updates.push({ channel, ts, text }); },
    async deleteMessage(_channel, ts) { deletes.push(ts); },
    async react(_channel, ts, emoji) { reactions.push({ ts, emoji }); },
    async unreact(_channel, ts, emoji) { unreactions.push({ ts, emoji }); },
    async postThread(imChannel, threadTs, text) { threadPosts.push({ imChannel, threadTs, text }); return String(++n); },
    async updateThread(imChannel, ts, text) { threadUpdates.push({ imChannel, ts, text }); },
    async setAssistantStatus(imChannel, threadTs, status) { statuses.push({ imChannel, threadTs, status }); },
    async setSuggestedPrompts(imChannel, threadTs, prompts) { suggested.push({ imChannel, threadTs, prompts }); },
    async setAssistantTitle(imChannel, threadTs, title) { titles.push({ imChannel, threadTs, title }); },
    onAssistantThreadStarted(cb) { asstStartCb = cb; },
    onAssistantMessage(cb) { asstMsgCb = cb; },
    onMessage() {},
    async ensureChannel(name) { return `C-${name}`; },
  };
  return {
    port, posts, updates, deletes, reactions, unreactions,
    threadPosts, threadUpdates, statuses, suggested, titles,
    emitAsstMessage: (m: any) => asstMsgCb?.(m), emitAsstStart: (m: any) => asstStartCb?.(m),
  };
}

function harness(opts: { tmuxHasSession?: boolean; promptAfterPolls?: number; busyPolls?: number; approvalTimeoutMs?: number; sessions?: Array<{ id: string; label: string }>; lastSession?: Record<string, string>; prompts?: string[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gw-int-"));
  const transcript = join(dir, "t.jsonl");
  writeFileSync(transcript, "");
  const slack = fakeSlack();
  const tmuxCalls: string[][] = [];
  const submitted: string[] = []; // messages injectPrompt actually submitted into the pane
  let sessionUp = opts.tmuxHasSession ?? false;
  let capturePaneCalls = 0;
  let boxText = ""; // models claude's input box: C-u clears, `-l -- <text>` fills, Enter submits
  const run: Run = (args) => {
    tmuxCalls.push(args);
    if (args[0] === "has-session") return { stdout: "", exitCode: sessionUp ? 0 : 1 };
    if (args[0] === "new-session") { sessionUp = true; return { stdout: "", exitCode: 0 }; }
    if (args[0] === "list-panes") return { stdout: "%99999\n", exitCode: 0 };
    if (args[0] === "send-keys") {
      const rest = args.slice(1);
      if (rest.includes("C-u")) boxText = "";
      else if (rest.includes("--")) boxText = rest[rest.indexOf("--") + 1] ?? "";
      else if (rest.includes("Enter")) { if (boxText) submitted.push(boxText); boxText = ""; }
      return { stdout: "", exitCode: 0 };
    }
    if (args[0] === "capture-pane") {
      capturePaneCalls++;
      // busyPolls simulates claude mid-task (box shown + 'esc to interrupt'); promptAfterPolls
      // simulates a blank warm-up. Both default 0 = ready immediately.
      if (capturePaneCalls <= (opts.busyPolls ?? 0)) return { stdout: `working\n❯ ${boxText}\n  esc to interrupt\n`, exitCode: 0 };
      if (capturePaneCalls <= (opts.busyPolls ?? 0) + (opts.promptAfterPolls ?? 0)) return { stdout: "starting…\n", exitCode: 0 };
      return { stdout: `welcome\n❯ ${boxText}\n`, exitCode: 0 }; // empty box → READY_BOX; filled → activeBox holds text
    }
    return { stdout: "", exitCode: 1 };
  };
  const cfg = parseGatewayConfig(JSON.stringify({
    allowUsers: ["U1"],
    channels: { "cc-proj": { room: "proj", workdir: "/w/proj" } },
  }), "/Users/u");
  let stateRaw: string | null = opts.lastSession ? JSON.stringify({ bindings: {}, lastSession: opts.lastSession }) : null;
  const gw = createGateway({
    cfg, slack: slack.port, run,
    loadStateRaw: () => stateRaw, saveStateRaw: (r) => { stateRaw = r; },
    sleep: async () => {}, pollMs: 1000, promptTimeoutMs: 1000, approvalTimeoutMs: opts.approvalTimeoutMs ?? 5000,
    listSessions: () => opts.sessions ?? [],
    listSessionPrompts: () => opts.prompts ?? [],
  });
  const hook = (body: unknown) => gw.hookApp(new Request("http://x/hook", { method: "POST", body: JSON.stringify(body) }));
  return { gw, hook, transcript, slack, tmuxCalls, submitted, getState: () => stateRaw };
}

const inbound = (text: string, user = "U1", channelName = "cc-proj"): InboundMsg =>
  ({ channelName, user, text });

test("inbound Slack message spawns tmux+claude and injects the text directly into the pane", async () => {
  const { gw, tmuxCalls, submitted } = harness();
  await gw.handleInbound(inbound("run the tests"));
  // spawned detached in the mapped workdir
  expect(tmuxCalls[tmuxCalls.findIndex((c) => c[0] === "new-session")]!)
    .toEqual(["new-session", "-d", "-s", "proj", "-c", "/w/proj", "-e", "SLACK_GATEWAY_SESSION=1", "claude"]);
  // the message was typed + submitted into the pane (no squad framing)
  expect(submitted).toEqual(["run the tests"]);
});

test("reactions: 👀 acknowledges a received message the instant it's accepted", async () => {
  const { gw, slack } = harness({ tmuxHasSession: true });
  await gw.handleInbound({ channelName: "cc-proj", user: "U1", text: "do it", ts: "111.1" });
  expect(slack.reactions.some((r) => r.ts === "111.1" && r.emoji === "eyes")).toBe(true);
});

test("reactions: ❌ is added when delivery fails", async () => {
  const slack = fakeSlack();
  const run: Run = (a) => a[0] === "new-session" ? { stdout: "", exitCode: 1 } : { stdout: "", exitCode: a[0] === "has-session" ? 1 : 0 };
  const cfg = parseGatewayConfig(JSON.stringify({ allowUsers: ["U1"], channels: { "cc-proj": { room: "proj", workdir: "/w/proj" } } }), "/Users/u");
  const gw = createGateway({
    cfg, slack: slack.port, run, loadStateRaw: () => null, saveStateRaw: () => {},
    sleep: async () => {}, pollMs: 1000, promptTimeoutMs: 1000, approvalTimeoutMs: 50, listSessions: () => [], listSessionPrompts: () => [],
  });
  await gw.handleInbound({ channelName: "cc-proj", user: "U1", text: "do it", ts: "222.2" }); // new-session fails → throws
  expect(slack.reactions.some((r) => r.ts === "222.2" && r.emoji === "eyes")).toBe(true); // acknowledged
  expect(slack.reactions.some((r) => r.ts === "222.2" && r.emoji === "x")).toBe(true);    // then failed
});

test("inbound from non-allowlisted user, unmapped channel, or message subtype is dropped", async () => {
  const { gw, tmuxCalls, submitted } = harness();
  await gw.handleInbound(inbound("hi", "U_EVIL"));
  await gw.handleInbound(inbound("hi", "U1", "random-channel"));
  await gw.handleInbound({ ...inbound("hi"), subtype: "message_changed" }); // edit events must not re-inject
  await gw.handleInbound({ ...inbound("hi"), bot_id: "B1" });
  expect(submitted).toEqual([]);                                  // nothing injected
  expect(tmuxCalls.some((c) => c[0] === "new-session")).toBe(false); // and no session spawned
});

test("a message sent while claude is busy posts a ⏳ queued notice, then delivers once idle", async () => {
  const { gw, slack, submitted } = harness({ tmuxHasSession: true, busyPolls: 3 });
  await gw.handleInbound(inbound("do the thing"));
  expect(slack.posts.some((p) => p.text.includes("⏳") && p.text.includes("queued"))).toBe(true);
  expect(submitted).toEqual(["do the thing"]); // still delivered after the busy window
});

test("existing unregistered tmux session is adopted — no new-session, no kill-session", async () => {
  const { gw, tmuxCalls, submitted } = harness({ tmuxHasSession: true });
  await gw.handleInbound(inbound("hello"));
  expect(tmuxCalls.some((c) => c[0] === "new-session")).toBe(false);
  expect(tmuxCalls.some((c) => c[0] === "kill-session")).toBe(false);
  expect(submitted).toEqual(["hello"]);                          // injected into the adopted pane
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

// ---- Assistant DM surface ----

const dm = (text: string, over: Partial<{ imChannel: string; threadTs: string; user: string; contextChannelName: string }> = {}) =>
  ({ imChannel: over.imChannel ?? "D1", threadTs: over.threadTs ?? "T1", user: over.user ?? "U1", text, contextChannelName: over.contextChannelName });

test("assistant DM: a message routes to the project (via context) and injects into its pane", async () => {
  const { gw, tmuxCalls, submitted } = harness();
  await gw.handleAssistantInbound(dm("run the tests", { contextChannelName: "cc-proj" }));
  expect(tmuxCalls.some((c) => c[0] === "new-session" && c.includes("proj"))).toBe(true); // spawned the room
  expect(submitted).toEqual(["run the tests"]); // injected, no squad framing
});

test("assistant DM: claude's replies mirror into the DM thread, not the channel", async () => {
  const { gw, hook, transcript, slack } = harness({ tmuxHasSession: true });
  await gw.handleAssistantInbound(dm("hi", { contextChannelName: "cc-proj" })); // claims proj's dest = this DM thread
  await hook({ hook_event_name: "SessionStart", session_id: "s1", transcript_path: transcript, cwd: "/w/proj" });
  appendFileSync(transcript, `{"type":"assistant","message":{"content":[{"type":"text","text":"All green."}]}}\n`);
  await gw.pumpAll();
  expect(slack.threadPosts.some((p) => p.imChannel === "D1" && p.threadTs === "T1" && p.text.includes("All green."))).toBe(true);
  expect(slack.posts.some((p) => p.text.includes("All green."))).toBe(false); // NOT to the channel
});

test("assistant DM: the real setStatus indicator is set while busy and cleared when idle", async () => {
  let busy = false;
  const slack = fakeSlack();
  const run: Run = (a) => {
    if (a[0] === "has-session") return { stdout: "", exitCode: 0 };
    if (a[0] === "list-panes") return { stdout: "%1\n", exitCode: 0 };
    if (a[0] === "send-keys") return { stdout: "", exitCode: 0 };
    if (a[0] === "capture-pane") return { stdout: busy ? "work\n❯ \n  esc to interrupt\n" : "welcome\n❯ \n", exitCode: 0 };
    return { stdout: "", exitCode: 0 };
  };
  const cfg = parseGatewayConfig(JSON.stringify({ allowUsers: ["U1"], channels: { "cc-proj": { room: "proj", workdir: "/w/proj" } } }), "/Users/u");
  const dir = mkdtempSync(join(tmpdir(), "gw-dm-"));
  const transcript = join(dir, "t.jsonl"); writeFileSync(transcript, "");
  let stateRaw: string | null = null;
  const gw = createGateway({
    cfg, slack: slack.port, run, loadStateRaw: () => stateRaw, saveStateRaw: (r) => { stateRaw = r; },
    sleep: async () => {}, pollMs: 1000, promptTimeoutMs: 1000, approvalTimeoutMs: 5000, listSessions: () => [], listSessionPrompts: () => [],
  });
  const hook = (body: unknown) => gw.hookApp(new Request("http://x/hook", { method: "POST", body: JSON.stringify(body) }));
  await gw.handleAssistantInbound({ imChannel: "D1", threadTs: "T1", user: "U1", text: "go", contextChannelName: "cc-proj" });
  await hook({ hook_event_name: "SessionStart", session_id: "s1", transcript_path: transcript, cwd: "/w/proj" });
  busy = true; await gw.pumpAll();
  expect(slack.statuses.at(-1)).toEqual({ imChannel: "D1", threadTs: "T1", status: "claude is working…" });
  busy = false; await gw.pumpAll();
  expect(slack.statuses.at(-1)).toEqual({ imChannel: "D1", threadTs: "T1", status: "" }); // cleared
});

test("assistant DM: !use sets the thread's project and persists it", async () => {
  const { gw, slack, getState } = harness();
  await gw.handleAssistantInbound(dm("!use proj"));
  expect(slack.threadPosts.at(-1)!.text).toContain("drives `proj`");
  expect(JSON.parse(getState()!).dmThreads["D1:T1"].room).toBe("proj"); // persisted
  // A later message with no context uses the selection.
  await gw.handleAssistantInbound(dm("do it"));
  expect(slack.titles.some((t) => t.title === "proj")).toBe(true);
});

test("assistant DM: !use with a bad/absent room lists the choices", async () => {
  const { gw, slack } = harness();
  await gw.handleAssistantInbound(dm("!use nope"));
  expect(slack.threadPosts.at(-1)!.text).toContain("`proj`"); // the configured room is offered
});

test("assistant thread start offers one suggested prompt per project", async () => {
  const { gw, slack } = harness();
  await gw.handleAssistantStart({ imChannel: "D1", threadTs: "T1" });
  expect(slack.suggested.at(-1)!.prompts).toEqual(["Work on proj"]);
});

test("assistant DM: a non-allowlisted user is ignored", async () => {
  const { gw, submitted } = harness();
  await gw.handleAssistantInbound(dm("run", { user: "U2", contextChannelName: "cc-proj" }));
  expect(submitted).toEqual([]);
});

test("approvals are room-keyed: 🔐 posts to the active DM thread and a y from the DM allows it", async () => {
  const { gw, hook, transcript, slack } = harness({ tmuxHasSession: true });
  await gw.handleAssistantInbound(dm("edit the file", { contextChannelName: "cc-proj" })); // proj dest = DM
  await hook({ hook_event_name: "SessionStart", session_id: "s1", transcript_path: transcript, cwd: "/w/proj" });
  const decision = hook({ hook_event_name: "PreToolUse", session_id: "s1", tool_name: "Bash", tool_input: { command: "ls" } });
  await new Promise((r) => setTimeout(r, 5));
  expect(slack.threadPosts.some((p) => p.imChannel === "D1" && p.text.includes("🔐"))).toBe(true); // asked in the DM
  await gw.handleAssistantInbound(dm("y")); // answer from the DM
  const res = await (await decision).json() as any;
  expect(res.hookSpecificOutput.permissionDecision).toBe("allow");
});

test("!new <path> creates the directory, registers the project, and opens CC there (channel surface)", async () => {
  const { gw, tmuxCalls, slack } = harness({ tmuxHasSession: false });
  const path = join(mkdtempSync(join(tmpdir(), "gw-newproj-")), "brandnew");
  expect(existsSync(path)).toBe(false);
  await gw.handleInbound(inbound(`!new ${path}`));
  expect(existsSync(path)).toBe(true);                                   // dir created
  expect(tmuxCalls.some((c) => c[0] === "new-session" && c.includes("brandnew"))).toBe(true); // CC opened in room "brandnew"
  expect(slack.posts.at(-1)!.text).toContain("🆕");
  expect(slack.posts.at(-1)!.text).toContain("brandnew");
});

test("!new <path> from the DM creates the project and binds THIS thread to it", async () => {
  const { gw, tmuxCalls, slack, getState } = harness();
  const path = join(mkdtempSync(join(tmpdir(), "gw-dmnew-")), "dmproj");
  await gw.handleAssistantInbound(dm(`!new ${path}`));
  expect(existsSync(path)).toBe(true);
  expect(tmuxCalls.some((c) => c[0] === "new-session" && c.includes("dmproj"))).toBe(true);
  expect(JSON.parse(getState()!).dmThreads["D1:T1"].room).toBe("dmproj"); // thread now drives it
  expect(slack.threadPosts.at(-1)!.text).toContain("🆕");
  expect(slack.titles.some((t) => t.title === "dmproj")).toBe(true);
});

test("!new (no path) starts a fresh session: kills the pane and forgets the resumable session", async () => {
  const { gw, tmuxCalls, slack, getState } = harness({ tmuxHasSession: true, lastSession: { proj: "s1" } });
  await gw.handleInbound(inbound("!new"));
  expect(tmuxCalls.some((c) => c[0] === "kill-session")).toBe(true);     // pane killed
  expect(JSON.parse(getState()!).lastSession.proj).toBeUndefined();      // auto-continue target dropped → next msg spawns fresh
  expect(slack.posts.at(-1)!.text).toContain("fresh session");
});

test("!new <relative> is rejected with a hint (needs an absolute or ~ path)", async () => {
  const { gw, slack } = harness();
  await gw.handleInbound(inbound("!new somewhere"));
  expect(slack.posts.at(-1)!.text).toContain("absolute path");
});

test("typing indicator: the receipt reaction swaps 👀 → ⏳ while busy → ✅ when idle", async () => {
  // A bespoke run whose pane busy-state we toggle by hand, so we control the busy→idle edge the
  // poll-driven indicator keys off (the harness's busyPolls counter can't model idle→busy→idle).
  let busy = false;
  let boxText = ""; // models the input box like the main harness (C-u clears, `-l -- text` fills, Enter submits)
  const slack = fakeSlack();
  const run: Run = (a) => {
    if (a[0] === "has-session") return { stdout: "", exitCode: 0 };
    if (a[0] === "list-panes") return { stdout: "%1\n", exitCode: 0 };
    if (a[0] === "send-keys") {
      const rest = a.slice(1);
      if (rest.includes("C-u")) boxText = "";
      else if (rest.includes("--")) boxText = rest[rest.indexOf("--") + 1] ?? "";
      else if (rest.includes("Enter")) boxText = "";
      return { stdout: "", exitCode: 0 };
    }
    if (a[0] === "capture-pane") return { stdout: busy ? `work\n❯ ${boxText}\n  esc to interrupt\n` : `welcome\n❯ ${boxText}\n`, exitCode: 0 };
    return { stdout: "", exitCode: 0 };
  };
  const cfg = parseGatewayConfig(JSON.stringify({ allowUsers: ["U1"], channels: { "cc-proj": { room: "proj", workdir: "/w/proj" } } }), "/Users/u");
  const dir = mkdtempSync(join(tmpdir(), "gw-tind-"));
  const transcript = join(dir, "t.jsonl");
  writeFileSync(transcript, "");
  let stateRaw: string | null = null;
  const gw = createGateway({
    cfg, slack: slack.port, run, loadStateRaw: () => stateRaw, saveStateRaw: (r) => { stateRaw = r; },
    sleep: async () => {}, pollMs: 1000, promptTimeoutMs: 1000, approvalTimeoutMs: 5000, listSessions: () => [], listSessionPrompts: () => [],
  });
  const hook = (body: unknown) => gw.hookApp(new Request("http://x/hook", { method: "POST", body: JSON.stringify(body) }));

  await gw.handleInbound({ channelName: "cc-proj", user: "U1", text: "hello", ts: "777.7" }); // 👀 receipt
  expect(slack.reactions.some((r) => r.ts === "777.7" && r.emoji === "eyes")).toBe(true);
  await hook({ hook_event_name: "SessionStart", session_id: "s1", transcript_path: transcript, cwd: "/w/proj" }); // bind s1 → cc-proj

  busy = true; await gw.pumpAll(); // busy observed → 👀 swaps to ⏳
  expect(slack.unreactions).toContainEqual({ ts: "777.7", emoji: "eyes" });
  expect(slack.reactions.some((r) => r.ts === "777.7" && r.emoji === "hourglass_flowing_sand")).toBe(true);

  busy = false; await gw.pumpAll(); // idle → ⏳ swaps to ✅ (terminal)
  expect(slack.unreactions).toContainEqual({ ts: "777.7", emoji: "hourglass_flowing_sand" });
  expect(slack.reactions.some((r) => r.ts === "777.7" && r.emoji === "white_check_mark")).toBe(true);

  const reactCount = slack.reactions.length;
  await gw.pumpAll(); // turn done → no further reactions
  expect(slack.reactions.length).toBe(reactCount);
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

test("control commands: !help lists, !stop/!mode/!keys send raw keys (no prompt injection)", async () => {
  const { gw, tmuxCalls, submitted, slack } = harness({ tmuxHasSession: true });
  await gw.handleInbound(inbound("!help"));
  expect(slack.posts.at(-1)!.text).toContain("!stop");
  await gw.handleInbound(inbound("!stop"));
  expect(tmuxCalls.at(-1)).toEqual(["send-keys", "-t", "proj", "Escape"]); // slack.post isn't a tmux call, so Escape is last
  await gw.handleInbound(inbound("!mode"));
  expect(tmuxCalls.some((c) => c[0] === "send-keys" && c.includes("BTab"))).toBe(true);
  await gw.handleInbound(inbound("!keys Down Enter"));
  expect(tmuxCalls.some((c) => c[0] === "send-keys" && c.at(-2) === "Down" && c.at(-1) === "Enter")).toBe(true);
  await gw.handleInbound(inbound("!status"));
  expect(slack.posts.at(-1)!.text).toContain("🖥"); // pane snapshot header
  expect(slack.posts.at(-1)!.text).toContain("❯"); // the fake pane snapshot includes the prompt
  expect(submitted).toEqual([]); // control commands never inject a prompt
});

test("!status heads the snapshot with the live session's short id + label", async () => {
  const sessions = [{ id: "abc12345-dead-beef", label: "07-19 09:10 · build the gateway" }];
  const { gw, slack } = harness({ tmuxHasSession: true, lastSession: { proj: "abc12345-dead-beef" }, sessions });
  await gw.handleInbound(inbound("!status"));
  const text = slack.posts.at(-1)!.text;
  expect(text).toContain("session `abc12345`"); // short id (first 8 chars)
  expect(text).toContain("build the gateway"); // its first-prompt label
});

test("!status with no tracked session says so instead of a bogus id", async () => {
  const { gw, slack } = harness({ tmuxHasSession: true }); // no lastSession
  await gw.handleInbound(inbound("!status"));
  expect(slack.posts.at(-1)!.text).toContain("no tracked session");
});

test("!history lists recent prompts, and !history <n> re-sends one into the pane", async () => {
  const prompts = ["run the tests", "fix the lint error", "what changed?"];
  const { gw, slack, submitted } = harness({ tmuxHasSession: true, lastSession: { proj: "s1" }, prompts });
  await gw.handleInbound(inbound("!history"));
  const list = slack.posts.at(-1)!.text;
  expect(list).toContain("1. run the tests");
  expect(list).toContain("3. what changed?");
  await gw.handleInbound(inbound("!history 2"));
  expect(slack.posts.at(-1)!.text).toContain("re-sending: fix the lint error");
  expect(submitted).toEqual(["fix the lint error"]); // prompt 2 injected as a real message
});

test("!history with no session says so; !history <n> without a prior list explains", async () => {
  const { gw, slack } = harness({ tmuxHasSession: true }); // no lastSession
  await gw.handleInbound(inbound("!history"));
  expect(slack.posts.at(-1)!.text).toContain("no history yet");
});

test("!resume lists past sessions, and !resume <n> resumes that session id (kills any live pane first)", async () => {
  const sessions = [{ id: "aaa", label: "07-18 15:25 · what files" }, { id: "bbb", label: "07-18 15:12 · fix bug" }];
  const { gw, tmuxCalls, slack } = harness({ tmuxHasSession: true, sessions, lastSession: { proj: "aaa" } });
  await gw.handleInbound(inbound("!resume"));
  expect(slack.posts.at(-1)!.text).toContain("1. 🟢 07-18 15:25 · what files"); // live session marked
  expect(slack.posts.at(-1)!.text).toContain("← current");
  expect(slack.posts.at(-1)!.text).toContain("2. 07-18 15:12 · fix bug"); // the other, unmarked
  await gw.handleInbound(inbound("!resume 2"));
  expect(tmuxCalls.some((c) => c[0] === "kill-session")).toBe(true); // no concurrent resume
  const spawn = tmuxCalls.find((c) => c[0] === "new-session")!;
  expect(spawn.slice(-2)).toEqual(["--resume", "bbb"]); // resumed the 2nd session's id
  expect(slack.posts.at(-1)!.text).toContain("resumed session 2");
});

test("auto-continue: a spawn after restart resumes the room's last on-disk session", async () => {
  const { gw, tmuxCalls } = harness({ lastSession: { proj: "prev123" }, sessions: [{ id: "prev123", label: "earlier" }] });
  await gw.handleInbound(inbound("keep going"));
  const spawn = tmuxCalls.find((c) => c[0] === "new-session")!;
  expect(spawn.slice(-2)).toEqual(["--resume", "prev123"]); // resumed, not fresh
});

test("auto-continue is skipped when the last session is no longer on disk (spawns fresh)", async () => {
  const { gw, tmuxCalls } = harness({ lastSession: { proj: "gone" }, sessions: [] });
  await gw.handleInbound(inbound("hi"));
  const spawn = tmuxCalls.find((c) => c[0] === "new-session")!;
  expect(spawn.includes("--resume")).toBe(false); // fresh, since "gone" isn't listed
});

test("!mode cycles and reports the resulting mode from the pane footer", async () => {
  // fake pane whose footer shows a mode line after BTab
  const dir = "/w/proj";
  let sess = true;
  const posts: Array<{ channel: string; text: string }> = [];
  const slackPort: SlackPort = {
    async start() {}, async post(c, t) { posts.push({ channel: c, text: t }); return "1"; },
    async update() {}, async deleteMessage() {}, async react() {}, async unreact() {}, onMessage() {}, async ensureChannel(n) { return `C-${n}`; },
    async postThread() { return "1"; }, async updateThread() {}, async setAssistantStatus() {}, async setSuggestedPrompts() {}, async setAssistantTitle() {}, onAssistantThreadStarted() {}, onAssistantMessage() {},
  };
  const run: Run = (a) => {
    if (a[0] === "has-session") return { stdout: "", exitCode: sess ? 0 : 1 };
    if (a[0] === "capture-pane") return { stdout: "…\n⏵⏵ auto-accept edits on · ? for shortcuts\n", exitCode: 0 };
    return { stdout: "", exitCode: 0 };
  };
  const cfg = parseGatewayConfig(JSON.stringify({ allowUsers: ["U1"], channels: { "cc-proj": { room: "proj", workdir: dir } } }), "/Users/u");
  const gw = createGateway({
    cfg, slack: slackPort, run, loadStateRaw: () => null, saveStateRaw: () => {},
    sleep: async () => {}, pollMs: 1000, promptTimeoutMs: 1000, approvalTimeoutMs: 50, listSessions: () => [],
  });
  await gw.handleInbound({ channelName: "cc-proj", user: "U1", text: "!mode" });
  expect(posts.at(-1)!.text).toBe("🔀 ⏵⏵ auto-accept edits on");
});

test("control commands: !keys with no args and unknown !cmd explain, !stop with no session warns", async () => {
  const { gw, slack } = harness(); // no session
  await gw.handleInbound(inbound("!keys"));
  expect(slack.posts.at(-1)!.text).toContain("usage:");
  await gw.handleInbound(inbound("!bogus"));
  expect(slack.posts.at(-1)!.text).toContain("unknown command");
  await gw.handleInbound(inbound("!stop"));
  expect(slack.posts.at(-1)!.text).toContain("no live");
});

test("PreToolUse relays a 🔐 approval to Slack; a 'y' reply returns permissionDecision allow", async () => {
  const { gw, hook, transcript, slack } = harness();
  await hook({ hook_event_name: "SessionStart", session_id: "s1", transcript_path: transcript, cwd: "/w/proj" });
  const respP = hook({ hook_event_name: "PreToolUse", session_id: "s1", tool_name: "Bash", tool_input: { command: "bun test" } });
  await new Promise((r) => setTimeout(r, 0)); // let the post + pending-registration run
  expect(slack.posts.some((p) => p.text.startsWith("🔐") && p.text.includes("Bash") && p.text.includes("bun test"))).toBe(true);
  await gw.handleInbound(inbound("y")); // approve from Slack
  const decision = JSON.parse(await (await respP).text());
  expect(decision.hookSpecificOutput).toEqual({ hookEventName: "PreToolUse", permissionDecision: "allow" });
});

test("!auto on makes PreToolUse allow immediately without a Slack prompt; !auto off restores 🔐", async () => {
  const { gw, hook, transcript, slack } = harness();
  await hook({ hook_event_name: "SessionStart", session_id: "s1", transcript_path: transcript, cwd: "/w/proj" });
  await gw.handleInbound(inbound("!auto on"));
  expect(slack.posts.at(-1)!.text).toContain("auto-approve ON");
  const postsBefore = slack.posts.length;
  const decision = JSON.parse(await (await hook({ hook_event_name: "PreToolUse", session_id: "s1", tool_name: "Bash", tool_input: { command: "git log" } })).text());
  expect(decision.hookSpecificOutput.permissionDecision).toBe("allow"); // allowed without asking
  expect(slack.posts.length).toBe(postsBefore); // no 🔐 posted
  // turn it back off → PreToolUse relays again (a 'y' allows)
  await gw.handleInbound(inbound("!auto off"));
  const respP = hook({ hook_event_name: "PreToolUse", session_id: "s1", tool_name: "Bash", tool_input: { command: "ls" } });
  await new Promise((r) => setTimeout(r, 0));
  expect(slack.posts.some((p) => p.text.startsWith("🔐"))).toBe(true); // now it asks
  await gw.handleInbound(inbound("y"));
  expect(JSON.parse(await (await respP).text()).hookSpecificOutput.permissionDecision).toBe("allow");
});

test("PreToolUse 'n' reply denies; an unbound session gets {ok} (CC's normal flow)", async () => {
  const { gw, hook, transcript, slack } = harness();
  await hook({ hook_event_name: "SessionStart", session_id: "s1", transcript_path: transcript, cwd: "/w/proj" });
  const respP = hook({ hook_event_name: "PreToolUse", session_id: "s1", tool_name: "Bash", tool_input: { command: "rm -rf x" } });
  await new Promise((r) => setTimeout(r, 0));
  await gw.handleInbound(inbound("n"));
  expect(JSON.parse(await (await respP).text()).hookSpecificOutput.permissionDecision).toBe("deny");
  // a PreToolUse for a session with no binding does not post and returns the {ok} body
  const postsBefore = slack.posts.length;
  const unbound = JSON.parse(await (await hook({ hook_event_name: "PreToolUse", session_id: "nope", tool_name: "Bash" })).text());
  expect(unbound).toEqual({ ok: true });
  expect(slack.posts.length).toBe(postsBefore);
});

test("PreToolUse auto-denies when no one answers before the timeout", async () => {
  const { hook, transcript } = harness({ approvalTimeoutMs: 20 });
  await hook({ hook_event_name: "SessionStart", session_id: "s1", transcript_path: transcript, cwd: "/w/proj" });
  const decision = JSON.parse(await (await hook({ hook_event_name: "PreToolUse", session_id: "s1", tool_name: "Bash" })).text());
  expect(decision.hookSpecificOutput.permissionDecision).toBe("deny"); // timed out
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
  const slack2 = fakeSlack();
  const gw2 = createGateway({
    cfg: parseGatewayConfig(JSON.stringify({ allowUsers: ["U1"], channels: { "cc-proj": { room: "proj", workdir: "/w/proj" } } }), "/Users/u"),
    slack: slack2.port,
    run: () => ({ stdout: "", exitCode: 1 }),
    loadStateRaw: () => h.getState(), saveStateRaw: () => {},
    sleep: async () => {}, pollMs: 1000, promptTimeoutMs: 1000, approvalTimeoutMs: 50, listSessions: () => [], listSessionPrompts: () => [],
  });
  await gw2.pumpAll();
  expect(slack2.posts).toEqual([]); // already-mirrored turn not repeated
});

test("concurrent inbound messages serialize per room — one spawn, ordered delivery", async () => {
  const { gw, tmuxCalls, submitted } = harness({ promptAfterPolls: 3 });
  const p1 = gw.handleInbound(inbound("first"));
  const p2 = gw.handleInbound(inbound("second")); // arrives mid-warm-up
  await Promise.all([p1, p2]);
  expect(tmuxCalls.filter((c) => c[0] === "new-session").length).toBe(1);
  expect(submitted).toEqual(["first", "second"]); // injected in order, not interleaved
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
