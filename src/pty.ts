/**
 * The delivery primitive, decoupled: notifying an agent = writing keystrokes into its input pty.
 * tmux is just the *instrument* that hands a non-owning process (the daemon) a writable handle to a
 * pty it didn't create. This port keeps `deliver.ts` from knowing tmux at all — a direct-`openpty`
 * adapter (if squad ever owns the pty) would implement the same interface.
 */

export interface Injector {
  inject(text: string): void; // type `text` into the agent's input and submit it
  ready(): boolean;           // ADVISORY: input box looks idle & empty (best-effort, may be stale)
  alive(): boolean;           // the underlying pty/pane still exists
}

export type Run = (args: string[]) => { stdout: string; exitCode: number };

const tmuxRun: Run = (args) => {
  const p = Bun.spawnSync(["tmux", ...args]);
  return { stdout: p.stdout?.toString() ?? "", exitCode: p.exitCode };
};

/**
 * tmux-backed Injector. `run` is injectable for tests. CALIBRATED against the Claude Code TUI:
 * the input prompt char is `❯`; while the model works (incl. the post-turn stop-hook "Synthesizing…"
 * phase) the footer shows "esc to interrupt"; idle shows "← for agents"/"for shortcuts". The submitted
 * prompt also echoes as a `❯` history line, so we read the LAST `❯` line as the live box.
 */
export function tmuxInjector(socket: string | null, pane: string, run: Run = tmuxRun): Injector {
  const tmux = (args: string[]) => run(socket ? ["-S", socket, ...args] : args);
  return {
    inject(text) {
      // If the pane is scrolled into copy-mode (e.g. the user wheel-scrolled with `mouse on`), keys
      // would land in the scroll view, not claude — so drop out of it first.
      if (tmux(["display-message", "-p", "-t", pane, "#{pane_in_mode}"]).stdout.trim() === "1") {
        tmux(["send-keys", "-t", pane, "-X", "cancel"]);
      }
      // bracketed paste → the message lands as one cohesive block (won't interleave char-by-char with
      // a human mid-typing, and embedded newlines won't prematurely submit). Trailing Enter submits.
      tmux(["send-keys", "-t", pane, "-l", `\x1b[200~${text}\x1b[201~`]);
      tmux(["send-keys", "-t", pane, "Enter"]);
    },
    alive() {
      const r = tmux(["list-panes", "-a", "-F", "#{pane_id}"]);
      return r.exitCode === 0 && r.stdout.split("\n").map((s) => s.trim()).includes(pane);
    },
    ready() {
      const r = tmux(["capture-pane", "-p", "-t", pane]);
      if (r.exitCode !== 0) return false;
      const screen = r.stdout;
      if (/esc to interrupt|Synthesizing…|running stop hooks|Compacting|Cancelling/i.test(screen)) return false;
      const box = [...screen.split("\n").map((l) => l.replace(/\s+$/, ""))].reverse().find((l) => l.includes("❯"));
      return box !== undefined && /^\s*❯\s*$/.test(box);
    },
  };
}
