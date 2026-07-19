import type { Run } from "./run.ts";
import { spawnSync } from "node:child_process";

/** Production tmux runner. Uses node:child_process (the OpenClaw gateway host is Node, where
 *  `Bun.spawnSync` is undefined; node:child_process also works under Bun, so tests are unaffected). */
export const tmuxRun: Run = (args) => {
  const p = spawnSync("tmux", args, { encoding: "utf8" });
  return { stdout: p.stdout ?? "", exitCode: p.status ?? 1 };
};

export function sessionExists(run: Run, session: string): boolean {
  return run(["has-session", "-t", `=${session}`]).exitCode === 0;
}

/** First pane id of an existing session (used to ADOPT unregistered sessions — never kill them). */
export function resolvePane(run: Run, session: string): string {
  const p = run(["list-panes", "-t", `=${session}`, "-F", "#{pane_id}"]);
  const pane = p.stdout.trim().split("\n")[0] ?? "";
  if (p.exitCode !== 0 || !pane) throw new Error(`could not resolve pane id for ${session}`);
  return pane;
}

/**
 * Spawn `claude` detached in `workdir` as tmux session `session`; return its pane id.
 * SLACK_GATEWAY_SESSION marks this as a gateway-spawned (headless) session so the PreToolUse approval
 * shim relays tool prompts to Slack ONLY here — a user's own interactive claude (adopted, or started
 * by hand in a mapped dir) lacks the marker and keeps approving tools in its own pane.
 */
export function spawnClaudeSession(run: Run, session: string, workdir: string, claudeArgs: string[] = [], claudeBin = "claude"): string {
  const r = run(["new-session", "-d", "-s", session, "-c", workdir, "-e", "SLACK_GATEWAY_SESSION=1", claudeBin, ...claudeArgs]);
  if (r.exitCode !== 0) throw new Error(`tmux new-session failed for ${session}: ${r.stdout}`);
  return resolvePane(run, session);
}

export function capturePane(run: Run, session: string): string {
  // NB: target the bare session name, NOT `=${session}`. On tmux 3.7b (macOS) `capture-pane -t =name`
  // returns EMPTY (the `=` exact-match prefix breaks pane resolution for capture-pane, though it works
  // for has-session/list-panes). An exact session name still takes precedence over prefix matches.
  const r = run(["capture-pane", "-p", "-t", session]);
  return r.exitCode === 0 ? r.stdout : "";
}

/**
 * Permission mode from the pane's status footer — "⏸ manual mode on", "⏵⏵ accept edits on
 * (shift+tab to cycle)", "⏸ plan mode on", "⏵⏵ auto mode on". "" when no footer is visible.
 */
export function paneMode(screen: string): string {
  const m = screen.match(/[⏸⏵]+\s+([a-z][a-z ]*?)(?:\smode)?\son\b/);
  return m ? m[1]!.trim() : "";
}

/** The active input box is the last line beginning with the prompt char. */
export function activeBox(screen: string): string {
  const lines = screen.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) if (/^\s*❯/.test(lines[i]!)) return lines[i]!;
  return "";
}

/**
 * Inject a prompt into claude's input and submit it, robustly. The first keystrokes after the TUI
 * paints are silently dropped, and a naive retry of the *text* duplicates it — so each type attempt
 * is preceded by C-u (clear the box), and only the submit Enter is retried (an empty-box Enter is a
 * harmless no-op). Returns false if the text never landed cleanly or never submitted within budget.
 */
export async function injectPrompt(
  run: Run, session: string, text: string, sleep: (ms: number) => Promise<void>,
): Promise<boolean> {
  const marker = text.slice(0, 24);
  // A leading "!" or "/" typed into an EMPTY box toggles claude's shell/slash mode instead of
  // entering text — type such prompts with a leading space so they stay literal.
  const literal = /^[!/]/.test(text) ? ` ${text}` : text;
  // A just-spawned claude shows its input box a beat before it accepts keystrokes; typing into that
  // window is dropped. Settle, then retry — C-u clears the box (incl. any prompt suggestion) before
  // each attempt so a retry can never duplicate.
  await sleep(600);
  // Outer rounds cover a booting TUI that swallows keystrokes (or resets its box on a late
  // repaint) — each round re-types from scratch; C-u before typing makes retries duplicate-safe.
  for (let round = 0; round < 6; round++) {
    let typed = false;
    for (let i = 0; i < 12; i++) {
      // No ❯ box means a stray mode toggle (shell "!", slash menu) owns the composer from a previous
      // failed attempt — Escape exits it; on a normal idle box Escape is a harmless clear. Never
      // Escape the trust dialog (Esc there cancels/exits claude) — waitForPrompt accepts it instead.
      const screen = capturePane(run, session);
      if (!activeBox(screen) && !TRUST_DIALOG.test(screen)) {
        run(["send-keys", "-t", session, "Escape"]);
        await sleep(150);
      }
      run(["send-keys", "-t", session, "C-u"]);
      await sleep(150);
      run(["send-keys", "-t", session, "-l", "--", literal]);
      await sleep(400);
      const box = activeBox(capturePane(run, session));
      if (box.includes(marker) && box.split(marker).length === 2) { typed = true; break; } // exactly one copy present
    }
    if (!typed) continue;
    for (let i = 0; i < 6; i++) {
      run(["send-keys", "-t", session, "Enter"]);
      await sleep(400);
      const screen = capturePane(run, session);
      if (isBusy(screen)) return true; // generating on it
      const box = activeBox(screen);
      const outsideBox = screen.replace(box, "");
      // Truly submitted = the text left the box AND claude echoed it into the transcript area.
      // A cleared box WITHOUT the echo is a TUI reset that swallowed the text — re-type.
      if (!box.includes(marker) && outsideBox.includes(marker)) return true;
      if (!box.includes(marker) && !outsideBox.includes(marker)) break;
    }
  }
  return false;
}

// The READY input box is a line that is just the prompt char and whitespace (claude renders `❯ `).
// This deliberately does NOT match the trust dialog's `❯ 1. Yes, I trust this folder` (text after ❯).
// First-run gate for an untrusted directory; default-highlighted option is "Yes, I trust this folder".
const TRUST_DIALOG = /trust this folder|Yes, I trust/i;
// claude is generating when this shows — the input box is still drawn (you can queue-type into it),
// so an empty box alone does NOT mean "ready to submit". (Calibrated like squad's pty.ts busy-gate.)
export const BUSY_MARKER = /esc to interrupt|Synthesizing…|Compacting|Cancelling/i;

// The live working line ("✻ …· esc to interrupt)") renders just ABOVE the input box; claude's answer
// PROSE scrolls above THAT. Matching the busy marker against the whole pane misreads prose that
// merely contains a busy phrase (e.g. claude explaining this very heuristic, or pasting a footer) as
// "still generating" — which then wedges waitForPrompt until it times out and delivery fails, and
// makes the gateway post a spurious "…is queued" while claude is actually idle. So anchor on the
// input box and scan only a few lines up from it plus everything below — the live TUI chrome, never
// the transcript. FOOTER_LOOKBACK spans the status line's usual distance above the box (status line
// + optional "✘ Auto-update failed" notice + top border) with a little slack.
const FOOTER_LOOKBACK = 5;
export function liveFooter(screen: string): string {
  const lines = screen.replace(/\s+$/, "").split("\n");
  let box = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (/^\s*❯/.test(lines[i]!)) { box = i; break; }
  const from = box >= 0 ? Math.max(0, box - FOOTER_LOOKBACK) : Math.max(0, lines.length - 12);
  return lines.slice(from).join("\n");
}

/** claude is mid-generation (running a tool / thinking) — read from the live footer, NOT the prose. */
export function isBusy(screen: string): boolean {
  return BUSY_MARKER.test(liveFooter(screen));
}

/**
 * Ready to inject = an input box is present (empty OR holding stale text — injectPrompt clears it
 * with C-u first, so it must NOT require an empty box or a leftover message deadlocks every future
 * send), claude is not mid-generation, and it's not sitting on the trust dialog.
 */
export function isIdlePrompt(screen: string): boolean {
  return activeBox(screen) !== "" && !isBusy(screen) && !TRUST_DIALOG.test(screen);
}

/**
 * A freshly spawned claude takes seconds to reach its input prompt; squad's delivery would
 * force-inject after its 4s deadline into a not-yet-ready TUI and the keystrokes would be lost.
 * So the gateway holds the first send until the empty input box is visible (or timeoutMs elapses).
 * If claude opens on the "trust this folder?" dialog (untrusted workdir), accept it once (Enter on the
 * default "Yes") and keep waiting for the real input box.
 */
export async function waitForPrompt(
  run: Run, session: string, timeoutMs: number,
  sleep: (ms: number) => Promise<void>, nowFn: () => number = Date.now,
): Promise<boolean> {
  let deadline = nowFn() + timeoutMs;
  let lastTrustPress = 0;
  while (true) {
    const screen = capturePane(run, session);
    if (isIdlePrompt(screen)) return true; // idle box, NOT mid-generation
    // While claude is ACTIVELY working, keep waiting — a long task (minutes) shouldn't time out. The
    // timeout only bounds a NOT-busy, NOT-ready state (a stuck/blank startup) — reset it each time we
    // see progress so a message sent mid-turn queues until the turn finishes.
    if (isBusy(screen)) deadline = nowFn() + timeoutMs;
    else if (TRUST_DIALOG.test(screen) && nowFn() - lastTrustPress > 2000) {
      // Re-press while the dialog persists — a just-booting TUI can swallow the first Enter.
      run(["send-keys", "-t", session, "Enter"]); // accept the highlighted "Yes, I trust this folder"
      lastTrustPress = nowFn();
    }
    if (nowFn() >= deadline) return false;
    await sleep(250);
  }
}
