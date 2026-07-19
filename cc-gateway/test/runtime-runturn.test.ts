import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Run } from "../src/run.ts";
import { buildRuntime } from "../src/runtime.ts";

// Scripted pane: busy for `busyPolls` capture calls, then idle. Records submitted prompts.
// onSubmitAppend mimics claude: transcript lines are written only AFTER the prompt submits —
// pre-turn content is session history and must NOT stream (spawnedAt/offset gating).
function harness(transcript: string, opts: { busyPolls: number; onSubmitAppend?: string; appendAtCapture?: { count: number; lines: string } }) {
  let captures = 0; const submitted: string[] = []; let box = "";
  const run: Run = (a) => {
    if (a[0] === "has-session") return { stdout: "", exitCode: 0 };
    if (a[0] === "list-panes") return { stdout: "%7\n", exitCode: 0 };
    if (a[0] === "send-keys") {
      const rest = a.slice(1);
      if (rest.includes("C-u")) box = "";
      else if (rest.includes("--")) box = rest[rest.indexOf("--") + 1] ?? "";
      else if (rest.includes("Enter")) {
        if (box && opts.onSubmitAppend) appendFileSync(transcript, opts.onSubmitAppend);
        if (box) submitted.push(box); box = "";
      }
      return { stdout: "", exitCode: 0 };
    }
    if (a[0] === "capture-pane") {
      captures++;
      if (opts.appendAtCapture && captures === opts.appendAtCapture.count) appendFileSync(transcript, opts.appendAtCapture.lines);
      // Like real claude: submitted prompts are echoed into the transcript area above the box.
      const echo = submitted.length ? `❯ ${submitted[submitted.length - 1]}\n` : "";
      return { stdout: `w\n${echo}❯ ${box}\n${captures <= opts.busyPolls ? "  esc to interrupt\n" : ""}`, exitCode: 0 };
    }
    return { stdout: "", exitCode: 0 };
  };
  const rt = buildRuntime({ run, home: "/home/u", stateDir: mkdtempSync(join(tmpdir(), "acp-rt2-")), sleep: async () => {}, promptTimeoutMs: 1000, findTranscript: () => transcript });
  return { rt, submitted };
}

test("runTurn injects, lazily resolves the transcript, streams mapped events, ends with terminal done", async () => {
  const t = join(mkdtempSync(join(tmpdir(), "acp-tx-")), "t.jsonl"); writeFileSync(t, "");
  const { rt, submitted } = harness(t, {
    busyPolls: 1,
    onSubmitAppend: JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "All green." }] } }) + "\n",
  });
  const h = await rt.ensureSession({ sessionKey: "s", agent: "claude", mode: "persistent", cwd: "/w/proj" }); // handle transcriptPath="" (C2)
  const events: any[] = [];
  for await (const e of rt.runTurn({ handle: h, text: "run the tests", requestId: "r1" })) events.push(e);
  expect(submitted).toEqual(["run the tests"]);                                        // injected
  expect(events.some((e) => e.type === "text_delta" && e.text === "All green.")).toBe(true); // streamed (lazy-resolved transcript)
  expect(events.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });             // terminal
});

test("runTurn completes a short reply even when the pane is NEVER observed busy (C2 sawOutput path)", async () => {
  const t = join(mkdtempSync(join(tmpdir(), "acp-tx0-")), "t.jsonl"); writeFileSync(t, "");
  const { rt } = harness(t, {
    busyPolls: 0, // pane is idle from the very first poll
    onSubmitAppend: JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "quick" }] } }) + "\n",
  });
  const h = await rt.ensureSession({ sessionKey: "s", agent: "claude", mode: "persistent", cwd: "/w/proj" });
  const events: any[] = [];
  for await (const e of rt.runTurn({ handle: h, text: "hi", requestId: "r0" })) events.push(e);
  expect(events.some((e) => e.type === "text_delta" && e.text === "quick")).toBe(true);
  expect(events.at(-1)).toEqual({ type: "done", stopReason: "end_turn" }); // no ~10min stall
});

test("runTurn does not idle-out while a tool call is pending; streams its late result", async () => {
  const t = join(mkdtempSync(join(tmpdir(), "acp-tx3-")), "t.jsonl"); writeFileSync(t, "");
  const toolUse = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "tc1", name: "Bash", input: { command: "git log" } }] } }) + "\n";
  const toolDone =
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tc1", content: "1a045d2" }] } }) + "\n" +
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "1a045d2" }] } }) + "\n";
  // Pane is busy only for the first poll; the tool "runs" quietly for ~25 captures — far past
  // IDLE_CONFIRMATIONS — before its result lands. Pre-guard code ended the turn in that gap.
  const { rt } = harness(t, { busyPolls: 1, onSubmitAppend: toolUse, appendAtCapture: { count: 30, lines: toolDone } });
  const h = await rt.ensureSession({ sessionKey: "s", agent: "claude", mode: "persistent", cwd: "/w/proj" });
  const events: any[] = [];
  for await (const e of rt.runTurn({ handle: h, text: "run git log", requestId: "r3" })) events.push(e);
  expect(events.some((e) => e.type === "tool_call" && e.status === "completed")).toBe(true);
  expect(events.some((e) => e.type === "text_delta" && e.text === "1a045d2")).toBe(true);
  expect(events.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
});

test("runTurn aborts on signal with a cancelled done", async () => {
  const t = join(mkdtempSync(join(tmpdir(), "acp-tx2-")), "t.jsonl"); writeFileSync(t, "");
  const { rt } = harness(t, { busyPolls: 99 }); // stays busy → would run forever without abort
  const h = await rt.ensureSession({ sessionKey: "s", agent: "claude", mode: "persistent", cwd: "/w/proj" });
  const ac = new AbortController();
  const it = rt.runTurn({ handle: h, text: "long", requestId: "r2", signal: ac.signal });
  const events: any[] = [];
  const p = (async () => { for await (const e of it) events.push(e); })();
  ac.abort(); await p;
  expect(events.at(-1)).toEqual({ type: "done", stopReason: "cancelled" });
});
