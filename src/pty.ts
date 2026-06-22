/**
 * The delivery primitive, decoupled: notifying an agent = writing keystrokes into its input pty.
 * tmux is just the *instrument* that hands a non-owning process (the daemon) a writable handle to a
 * pty it didn't create. This port keeps `deliver.ts` from knowing tmux at all — a direct-`openpty`
 * adapter (if squad ever owns the pty) would implement the same interface.
 */

export interface Injector {
  inject(text: string): void; // type `text` into the agent's input and submit it
  ready(): boolean;           // ADVISORY: input box looks idle & empty (best-effort, may be stale)
  busy(): boolean;            // DEFINITIVELY generating (busy marker present) — do not inject mid-turn
  alive(): boolean;           // the underlying pty/pane still exists
}

export type Run = (args: string[]) => { stdout: string; exitCode: number };

const tmuxRun: Run = (args) => {
  const p = Bun.spawnSync(["tmux", ...args]);
  return { stdout: p.stdout?.toString() ?? "", exitCode: p.exitCode };
};

/**
 * Per-member-kind idle/empty calibration. The readiness gate is otherwise identical across kinds;
 * only these markers differ, so a new agent type = one row here (no branching in the gate logic).
 *   busyRe     — a string the TUI prints WHILE the model is generating (the "don't inject" tell)
 *   promptCh   — the input prompt char shown when idle (we read the LAST line containing it as the box)
 *   boxEmptyRe — that prompt line with nothing typed
 */
interface GateCfg { busyRe: RegExp; promptCh: string; boxEmptyRe: RegExp; }
const GATE: Record<string, GateCfg> = {
  // CALIBRATED against the Claude Code TUI: prompt `❯`; busy footer "esc to interrupt" (incl. the
  // post-turn stop-hook "Synthesizing…" phase). The submitted prompt echoes as a `❯` history line, so
  // reading the LAST `❯` line gives the live box.
  claude: {
    busyRe: /esc to interrupt|Synthesizing…|running stop hooks|Compacting|Cancelling/i,
    promptCh: "❯",
    boxEmptyRe: /^\s*❯\s*$/,
  },
  // goose: intentionally NO push gate. send-keys delivery to goose is a dead end past the busy-gate —
  // `goose session` has many TUI states (generating, ▸Skill/▸Terminal tool runs, approval menus) where
  // injected bracketed-paste lands as literal garbage, and scraping each is whack-a-mole. So kind=goose
  // is PULL-ONLY: isCalibrated('goose') is false → deliver.ts never pushes → the member receives by
  // running `squad msg read`. Real-time push+wake for goose comes from the goose-serve (ACP/HTTP)
  // delivery adapter, not pane scraping. (The busy-gate machinery below still hardens the claude path.)
};

/** Does this member kind have a calibrated readiness gate? Uncalibrated kinds are never pushed to
 *  (deliver.ts skips them) — receive is off until their GATE row is filled. */
export function isCalibrated(kind: string): boolean {
  return GATE[kind] !== undefined;
}

/** Is the model definitively generating? (busy marker present.) Pure + exported for tests. Used by
 *  deliver.ts to never force keystrokes into a running turn — on goose that even garbles, since
 *  bracketed paste isn't accepted mid-generation. Unknown kind → false. */
export function paneBusy(kind: string, screen: string): boolean {
  const g = GATE[kind];
  return g !== undefined && g.busyRe.test(screen);
}

/**
 * Is the pane idle with an empty input box, per the member kind's calibration? Pure + exported for
 * test/calibration. An unknown/uncalibrated kind returns false (and deliver.ts won't push to it).
 */
export function paneIdleEmpty(kind: string, screen: string): boolean {
  const g = GATE[kind];
  if (!g) return false;
  if (g.busyRe.test(screen)) return false;
  const box = [...screen.split("\n").map((l) => l.replace(/\s+$/, ""))].reverse().find((l) => l.includes(g.promptCh));
  return box !== undefined && g.boxEmptyRe.test(box);
}

/**
 * tmux-backed Injector. `run` is injectable for tests. `kind` selects the readiness calibration
 * (see GATE). inject()/alive() are kind-agnostic — only ready() consults the per-kind markers.
 */
export function tmuxInjector(socket: string | null, pane: string, kind: string = "claude", run: Run = tmuxRun): Injector {
  const tmux = (args: string[]) => run(socket ? ["-S", socket, ...args] : args);
  return {
    inject(text) {
      // If the pane is scrolled into copy-mode (e.g. the user wheel-scrolled with `mouse on`), keys
      // would land in the scroll view, not the agent — so drop out of it first.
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
      return paneIdleEmpty(kind, r.stdout);
    },
    busy() {
      const r = tmux(["capture-pane", "-p", "-t", pane]);
      if (r.exitCode !== 0) return false;
      return paneBusy(kind, r.stdout);
    },
  };
}
