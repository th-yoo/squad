import type { Run } from "../pty.ts";

/** Production tmux runner (default-socket tmux; spawned sessions live where the user attaches). */
export const tmuxRun: Run = (args) => {
  const p = Bun.spawnSync(["tmux", ...args]);
  return { stdout: p.stdout?.toString() ?? "", exitCode: p.exitCode };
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

/** Spawn `claude` detached in `workdir` as tmux session `session`; return its pane id. */
export function spawnClaudeSession(run: Run, session: string, workdir: string, claudeBin = "claude"): string {
  const r = run(["new-session", "-d", "-s", session, "-c", workdir, claudeBin]);
  if (r.exitCode !== 0) throw new Error(`tmux new-session failed for ${session}: ${r.stdout}`);
  return resolvePane(run, session);
}

export function capturePane(run: Run, session: string): string {
  const r = run(["capture-pane", "-p", "-t", `=${session}`]);
  return r.exitCode === 0 ? r.stdout : "";
}

/**
 * A freshly spawned claude takes seconds to reach its input prompt; squad's delivery would
 * force-inject after its 4s deadline into a not-yet-ready TUI and the keystrokes would be lost.
 * So the gateway holds the first send until the ❯ prompt is visible (or timeoutMs elapses).
 */
export async function waitForPrompt(
  run: Run, session: string, timeoutMs: number,
  sleep: (ms: number) => Promise<void>, nowFn: () => number = Date.now,
): Promise<boolean> {
  const deadline = nowFn() + timeoutMs;
  while (true) {
    if (capturePane(run, session).includes("❯")) return true;
    if (nowFn() >= deadline) return false;
    await sleep(250);
  }
}
