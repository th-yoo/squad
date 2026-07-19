import type { Run } from "./run.ts";
import { sessionExists, resolvePane, injectPrompt, capturePane, isBusy, waitForPrompt } from "./spawn.ts";
import { readNew } from "./tail.ts";
import { SessionStore, encodeHandle, decodeHandle, tmuxSessionName } from "./session-state.ts";
import { writeMode } from "./policy.ts";
import { mapTranscriptLine } from "./events.ts";
import type { AcpEvent } from "./acp-types.ts";
import { existsSync, statSync, readFileSync } from "node:fs";
import { encodeWorkdir } from "./sessions.ts";

export interface RuntimeDeps {
  run: Run; home: string; stateDir: string;
  sleep(ms: number): Promise<void>; promptTimeoutMs: number;
  findTranscript(workdir: string, sessionName: string): string;
}
export interface EnsureInput { sessionKey: string; agent: string; mode: "persistent" | "oneshot"; cwd?: string; resumeSessionId?: string; env?: Record<string, string>; }
export interface Handle { sessionKey: string; backend: string; runtimeSessionName: string; cwd?: string; }

const BACKEND_ID = "acp-tmux";
const IDLE_CONFIRMATIONS = 4;
const MAX_POLLS = 4000;

// Exact transcript for the pane's claude: Claude Code writes ~/.claude/sessions/<pid>.json
// ({sessionId, cwd, …}) at boot, and the transcript is projects/<enc(cwd)>/<sessionId>.jsonl.
// Beats newest-mtime guessing, which adopts a DIFFERENT claude's transcript whenever another
// session (e.g. the user's own interactive claude) shares the project dir.
function transcriptViaPid(run: Run, tmuxSession: string, home: string): string | null {
  const r = run(["display-message", "-p", "-t", tmuxSession, "#{pane_pid}"]);
  const pid = r.exitCode === 0 ? r.stdout.trim() : "";
  if (!/^\d+$/.test(pid)) return null;
  try {
    const j = JSON.parse(readFileSync(`${home}/.claude/sessions/${pid}.json`, "utf8"));
    if (typeof j.sessionId === "string" && typeof j.cwd === "string")
      return `${home}/.claude/projects/${encodeWorkdir(j.cwd)}/${j.sessionId}.jsonl`;
  } catch {}
  return null;
}

export function buildRuntime(deps: RuntimeDeps) {
  const store = new SessionStore();

  async function ensureSession(input: EnsureInput): Promise<Handle> {
    const sess = tmuxSessionName(input.sessionKey);
    const args = input.resumeSessionId ? ["--resume", input.resumeSessionId] : [];
    // spawn.ts's spawnClaudeSession hard-codes the SLACK_GATEWAY_SESSION marker, so we new-session
    // directly to set the ACP_TMUX_SESSION_KEY marker the PreToolUse hook gates on.
    let spawnedAt = 0; // adopting an existing pane: any existing transcript may be the live one
    if (!sessionExists(deps.run, sess)) {
      spawnedAt = Date.now(); // fresh spawn: only transcripts written from now on are this session's
      deps.run(["new-session", "-d", "-s", sess, "-c", input.cwd ?? deps.home, "-e", `ACP_TMUX_SESSION_KEY=${input.sessionKey}`, "claude", ...args]);
    }
    const pane = resolvePane(deps.run, sess);
    // C2: do NOT eagerly resolve the transcript — Claude Code writes <uuid>.jsonl lazily (often only
    // after the first prompt). runTurn re-resolves it. Store "" (a valid decodable string).
    store.init(input.sessionKey, { pane, transcriptPath: "" }, spawnedAt);
    return { sessionKey: input.sessionKey, backend: BACKEND_ID, runtimeSessionName: encodeHandle({ pane, transcriptPath: "" }), cwd: input.cwd };
  }

  async function cancel(input: { handle: Handle; reason?: string }): Promise<void> {
    const st = decodeHandle(input.handle.runtimeSessionName); if (!st) return;
    deps.run(["send-keys", "-t", st.pane, "Escape"]);
  }

  async function close(input: { handle: Handle; reason: string; discardPersistentState?: boolean }): Promise<void> {
    store.drop(input.handle.sessionKey);
    if (input.discardPersistentState) deps.run(["kill-session", "-t", `=${tmuxSessionName(input.handle.sessionKey)}`]);
  }

  async function setMode(input: { handle: Handle; mode: string }): Promise<void> {
    writeMode(deps.stateDir, input.handle.sessionKey, input.mode === "auto" ? "auto" : "normal");
  }

  // C1: matches AcpRuntimeCapabilities (types.openclaw-CXiJ86ZN.d.ts:69,103-110); the manager gates
  // set_mode dispatch on this exact fully-qualified control string.
  function getCapabilities() { return { controls: ["session/set_mode" as const] }; }

  async function* runTurn(input: { handle: Handle; text: string; requestId: string; signal?: AbortSignal }): AsyncIterable<AcpEvent> {
    const st = decodeHandle(input.handle.runtimeSessionName);
    if (!st) { yield { type: "error", message: "no session handle" }; yield { type: "done", stopReason: "failed" }; return; }
    const key = input.handle.sessionKey;
    if (!store.get(key)) store.init(key, { pane: st.pane, transcriptPath: st.transcriptPath }); // rehydrate after restart
    // A fresh spawn may sit on the trust dialog or a still-painting TUI — waitForPrompt accepts the
    // dialog and holds until the input box is ready (injectPrompt alone would fail the turn).
    await waitForPrompt(deps.run, tmuxSessionName(key), deps.promptTimeoutMs, deps.sleep);
    const spawnedAt = store.spawnedAt(key);
    // Resolve the transcript BEFORE the prompt lands whenever possible, and start past any
    // existing content — pre-inject content is never this turn's (adopted live sessions carry
    // whole-session history; --resume forks carry copied history), and offset 0 on such a file
    // replays it all into this turn's reply (the "duplicated previous reply" bug).
    let tpath = store.get(key)!.transcriptPath;
    if (!tpath || !existsSync(tpath)) {
      const cand = transcriptViaPid(deps.run, tmuxSessionName(key), deps.home)
        ?? (spawnedAt === 0 ? deps.findTranscript(input.handle.cwd ?? deps.home, key) : null);
      if (cand && !cand.endsWith("/pending.jsonl") && existsSync(cand)) {
        tpath = cand; store.get(key)!.transcriptPath = cand;
        store.setOffset(key, statSync(cand).size);
      }
    }
    if (!(await injectPrompt(deps.run, tmuxSessionName(key), input.text, deps.sleep))) {
      yield { type: "error", message: "could not submit prompt to pane" }; yield { type: "done", stopReason: "failed" }; return;
    }
    let sawBusy = false, sawOutput = false, idle = 0, polls = 0;
    // tool_use without its tool_result yet = a tool is in flight. The pane's busy marker can
    // flicker off mid-tool, and 4 quiet polls (~600ms) would end the turn before the result —
    // the idle exit must not fire while any tool call is unresolved (MAX_POLLS still bounds us).
    const pendingTools = new Set<string>();
    while (polls++ < MAX_POLLS) {
      if (input.signal?.aborted) { yield { type: "done", stopReason: "cancelled" }; return; }
      // C2: lazily (re)resolve the transcript until a real file exists — fixes the first-turn race
      // (a fresh claude writes its .jsonl only on the first prompt). Prefer the pid-exact path; the
      // mtime-gated fallback rejects an older session's transcript (post-!new the newest .jsonl is
      // the KILLED session's) but can still misfire when another claude shares the project dir.
      if (!tpath || tpath.endsWith("/pending.jsonl") || !existsSync(tpath)) {
        const exact = transcriptViaPid(deps.run, tmuxSessionName(key), deps.home);
        const cand = exact ?? deps.findTranscript(input.handle.cwd ?? deps.home, key);
        if (cand && !cand.endsWith("/pending.jsonl") && existsSync(cand) && (exact || statSync(cand).mtimeMs >= spawnedAt)) {
          tpath = cand; store.get(key)!.transcriptPath = cand;
        }
      }
      if (tpath && existsSync(tpath)) {
        const r = await readNew(tpath, store.offset(key));
        if (r.lines.length) {
          for (const line of r.lines) for (const ev of mapTranscriptLine(line)) {
            if (ev.type === "tool_call" && typeof ev.toolCallId === "string") {
              if (ev.status === "in_progress") pendingTools.add(ev.toolCallId);
              else pendingTools.delete(ev.toolCallId);
            }
            sawOutput = true; yield ev;
          }
          store.setOffset(key, r.offset);
        }
        const busy = isBusy(capturePane(deps.run, st.pane));
        if (busy) { sawBusy = true; idle = 0; }
        else if (r.lines.length === 0) { idle++; if ((sawBusy || sawOutput) && pendingTools.size === 0 && idle >= IDLE_CONFIRMATIONS) { yield { type: "done", stopReason: "end_turn" }; return; } }
        else idle = 0;
      } else {
        if (isBusy(capturePane(deps.run, st.pane))) { sawBusy = true; idle = 0; } else idle++;
      }
      await deps.sleep(150);
    }
    yield { type: "error", code: "ACP_TMUX_TIMEOUT", message: "turn timed out — claude may be waiting on an in-pane permission prompt; try `!auto on` or `tmux attach`" };
    yield { type: "done", stopReason: "failed" };
  }

  return { ensureSession, runTurn, cancel, close, setMode, getCapabilities, _store: store };
}
