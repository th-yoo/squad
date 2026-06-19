import type { Database } from "bun:sqlite";
import type { Message } from "./types.ts";
import * as ch from "./channels.ts";
import * as msg from "./messages.ts";
import { getDelivered, setDelivered } from "./registry.ts";

/**
 * pty notification: deliver a room's new messages by injecting them into each member's tmux pane.
 * No SSE, no polling — the member is a normal `claude` in tmux; we `tmux send-keys` into its prompt.
 *
 * Two watermarks: `delivered` = "injected up to seq N" (advanced here, drives retry); `cursors` =
 * "agent has read up to N" (advanced by `squad msg read`). deliverRoom runs SYNCHRONOUSLY (spawnSync,
 * no await) so read-feed → inject → advance-watermark is atomic vs the flush timer (no double-inject).
 */

export type TmuxRun = (args: string[]) => { stdout: string; exitCode: number };

const defaultRun: TmuxRun = (args) => {
  const p = Bun.spawnSync(["tmux", ...args]);
  return { stdout: p.stdout?.toString() ?? "", exitCode: p.exitCode };
};

const FEED_CAP = 20; // max messages per inject — bounds a backlog flood; the rest go next tick

function tmux(run: TmuxRun, socket: string | null, args: string[]) {
  return run(socket ? ["-S", socket, ...args] : args);
}

/** Is `pane` a live tmux pane on this server? */
export function paneAlive(run: TmuxRun, socket: string | null, pane: string): boolean {
  const r = tmux(run, socket, ["list-panes", "-a", "-F", "#{pane_id}"]);
  if (r.exitCode !== 0) return false;
  return r.stdout.split("\n").map((s) => s.trim()).includes(pane);
}

/**
 * The race gate: only inject when the claude TUI is at an idle prompt with an EMPTY input box, so we
 * never merge with text the human is mid-typing.
 *
 * ponytail: best-effort heuristic + re-capture before inject; residual TOCTOU recovered via
 * `squad msg read`. A real lock needs TUI cooperation that doesn't exist.
 *
 * CALIBRATED against the Claude Code TUI (capture-pane -p): the input prompt char is `❯`; while
 * the model is working (incl. the post-turn stop-hook "Synthesizing…" phase) the footer shows
 * "esc to interrupt"; when idle it shows "← for agents" / "for shortcuts" instead. The submitted
 * prompt also echoes as a history line starting `❯`, so we take the LAST `❯` line as the live box.
 */
export function paneIsIdleAndEmpty(run: TmuxRun, socket: string | null, pane: string): boolean {
  const r = tmux(run, socket, ["capture-pane", "-p", "-t", pane]);
  if (r.exitCode !== 0) return false;
  const screen = r.stdout;
  // (a) not mid-turn / not running stop hooks
  if (/esc to interrupt|Synthesizing…|running stop hooks|Compacting|Cancelling/i.test(screen)) return false;
  // (b) input box empty — the LAST `❯` line has nothing after the prompt char
  const lines = screen.split("\n").map((l) => l.replace(/\s+$/, ""));
  const box = [...lines].reverse().find((l) => l.includes("❯"));
  if (box === undefined) return false; // can't locate the box → don't risk an inject
  return /^\s*❯\s*$/.test(box);
}

function inject(run: TmuxRun, socket: string | null, pane: string, text: string): void {
  tmux(run, socket, ["send-keys", "-t", pane, "-l", text]);
  tmux(run, socket, ["send-keys", "-t", pane, "Enter"]);
}

function groupNameOf(db: Database, channelId: string): string {
  return db.query<{ group_name: string }, [string]>("SELECT group_name FROM channels WHERE id=?").get(channelId)?.group_name ?? channelId;
}

function fmt(room: string, feed: Message[]): string {
  const flat = (s: unknown) => String(s).replace(/\s*\n\s*/g, " ").trim();
  const line = (m: Message) => {
    const who = m.to?.length ? `${m.senderId}→${m.to.join(",")}` : m.senderId; // mark a scoped (--to) message
    return `${who}: ${flat((m.content as any)?.text ?? JSON.stringify(m.content))}`;
  };
  const hint = `(reply: squad msg send ${room} "…")`;
  return feed.length === 1
    ? `[squad #${room}] ${line(feed[0]!)}  ${hint}`
    : `[squad #${room}] ${feed.length} new — ${feed.map(line).join(" ¶ ")}  ${hint}`;
}

/**
 * Deliver `channelId`'s unread to every online member with a live, idle pane (excluding `senderId`;
 * "" excludes nobody, used by the flush loop). Busy/typing/dead panes are skipped — the flush retries.
 */
export function deliverRoom(db: Database, channelId: string, senderId: string, run: TmuxRun = defaultRun): void {
  const top = ch.maxSeq(db, channelId);
  if (top === 0) return;
  const room = groupNameOf(db, channelId);
  for (const m of ch.recipientInfos(db, channelId, senderId)) {
    if (m.status !== "online" || !m.pane) continue;
    const d = getDelivered(db, channelId, m.agentId);
    if (d >= top) continue;                                              // caught up — no query/capture
    const visible = msg.unreadFrom(db, channelId, m.agentId, d);         // visibility-filtered (--to)
    if (visible.length === 0) { setDelivered(db, channelId, m.agentId, top); continue; } // invisible tail → skip + advance (no capture, no spin)
    if (!paneAlive(run, m.socket, m.pane)) { ch.markPaneOffline(db, m.pane); continue; }
    if (!paneIsIdleAndEmpty(run, m.socket, m.pane)) continue;            // busy/typing → defer (retry on flush)
    const feed = visible.slice(0, FEED_CAP);
    if (!paneIsIdleAndEmpty(run, m.socket, m.pane)) continue;            // re-capture guard (shrink TOCTOU)
    inject(run, m.socket, m.pane, fmt(room, feed));
    // covered all visible → advance to top (skips any invisible tail too); else to the last injected seq
    setDelivered(db, channelId, m.agentId, feed.length === visible.length ? top : feed[feed.length - 1]!.seq);
  }
}

/** Retry pass: deliver any pending messages to panes that were busy/just-went-idle. Runs on a timer. */
export function flushAll(db: Database, run: TmuxRun = defaultRun): void {
  for (const { id } of db.query<{ id: string }, []>("SELECT id FROM channels WHERE group_name IS NOT NULL").all()) {
    deliverRoom(db, id, "", run);
  }
}
