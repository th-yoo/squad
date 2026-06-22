import type { Database } from "bun:sqlite";
import type { Message } from "./types.ts";
import * as ch from "./channels.ts";
import * as msg from "./messages.ts";
import { getDelivered, setDelivered } from "./registry.ts";
import { tmuxInjector, isCalibrated, type Injector } from "./pty.ts";

/**
 * pty notification: deliver a room's new messages by writing them into each member's input pty
 * (see pty.ts — tmux is just the instrument). No SSE, no polling.
 *
 * Two watermarks: `delivered` = "written up to seq N" (advanced here, drives retry); `cursors` =
 * "agent has read up to N" (advanced by `squad msg read`). deliverRoom runs SYNCHRONOUSLY so each
 * member's read-feed → inject → advance is atomic vs the flush timer.
 *
 * ADVISORY-DEADLINE gate: we *prefer* to inject when the box looks idle & empty (Injector.ready),
 * but `ready()` is only advisory — a stale capture or a dirty box must NOT stall a message forever.
 * So a message older than DEADLINE_MS is delivered regardless. This keeps merge-avoidance best-effort
 * while eliminating the silent never-arrives failure mode.
 */

export type MkInjector = (socket: string | null, pane: string, kind?: string) => Injector;
const defaultMk: MkInjector = (socket, pane, kind) => tmuxInjector(socket, pane, kind ?? "claude");

const FEED_CAP = 20;     // max messages per inject — bounds a backlog flood; the rest go next tick
const DEADLINE_MS = 4000; // a not-ready-but-not-busy box (stale/dirty/half-typed read) — force after this
// ponytail: a DEFINITIVELY busy pane (model generating) defers up to this — long enough to outlast a
// normal turn so we never force keystrokes into one (on goose that garbles: bracketed paste isn't
// accepted mid-generation). It's only a backstop against a stuck/stale "busy" read. Raise if real
// turns routinely exceed it; the proper fix for very long turns is an HTTP/serve adapter, not scraping.
const BUSY_DEADLINE_MS = 60_000;

function groupNameOf(db: Database, channelId: string): string {
  return db.query<{ group_name: string }, [string]>("SELECT group_name FROM channels WHERE id=?").get(channelId)?.group_name ?? channelId;
}

function fmt(room: string, feed: Message[], me: string): string {
  const flat = (s: unknown) => String(s).replace(/\s*\n\s*/g, " ").trim();
  const line = (m: Message) => {
    const who = m.to?.length ? `${m.senderId}→${m.to.join(",")}` : m.senderId; // mark a scoped (--to) message
    return `${who}: ${flat((m.content as any)?.text ?? JSON.stringify(m.content))}`;
  };
  // Smart reply-hint: if the latest message was scoped (--to), suggest replying back to the same
  // thread (sender + other recipients, minus me) so a directed exchange stays directed — instead of
  // the agent broadcasting its reply to the whole room. Broadcast messages keep a broadcast hint.
  const last = feed[feed.length - 1]!;
  const audience = last.to?.length ? [...new Set([last.senderId, ...last.to])].filter((id) => id !== me) : [];
  const hint = audience.length
    ? `**Specify recipients with --to** or it broadcasts to the whole room: squad msg send ${room} "…" --to ${audience.join(",")}`
    : `(reply: squad msg send ${room} "…")`;
  return feed.length === 1
    ? `[squad #${room}] ${line(feed[0]!)}  ${hint}`
    : `[squad #${room}] ${feed.length} new — ${feed.map(line).join(" ¶ ")}  ${hint}`;
}

/**
 * Deliver `channelId`'s unread to every online member with a live pane (excluding `senderId`;
 * "" excludes nobody, used by the flush loop).
 */
export function deliverRoom(
  db: Database, channelId: string, senderId: string,
  mk: MkInjector = defaultMk, now: () => number = () => Date.now(),
): void {
  const top = ch.maxSeq(db, channelId);
  if (top === 0) return;
  const room = groupNameOf(db, channelId);
  for (const m of ch.recipientInfos(db, channelId, senderId)) {
    if (m.status !== "online" || !m.pane) continue;
    const d = getDelivered(db, channelId, m.agentId);
    if (d >= top) continue;                                              // caught up — no work
    // Uncalibrated kind → no push (NOT even the deadline force): receive stays off until the kind's
    // GATE row is filled; such a member pulls with `squad msg read`. Advance the watermark anyway so a
    // later calibration delivers only NEW messages, not the whole backlog (the cursor/pull is separate).
    if (!isCalibrated(m.kind)) { setDelivered(db, channelId, m.agentId, top); continue; }
    const visible = msg.unreadFrom(db, channelId, m.agentId, d);         // visibility-filtered (--to)
    if (visible.length === 0) { setDelivered(db, channelId, m.agentId, top); continue; } // invisible tail → skip + advance
    const inj = mk(m.socket, m.pane, m.kind);
    if (!inj.alive()) { ch.markPaneOffline(db, m.pane); continue; }
    // Advisory gate: prefer an idle/empty box. If not ready, defer — for up to BUSY_DEADLINE_MS when the
    // model is definitively generating (never force into a running turn), else the short DEADLINE_MS so a
    // stale/dirty read can't stall delivery forever. Past the applicable limit, inject anyway.
    if (!inj.ready() && (now() - visible[0]!.ts) <= (inj.busy() ? BUSY_DEADLINE_MS : DEADLINE_MS)) continue;
    const feed = visible.slice(0, FEED_CAP);
    inj.inject(fmt(room, feed, m.agentId));
    setDelivered(db, channelId, m.agentId, feed.length === visible.length ? top : feed[feed.length - 1]!.seq);
  }
}

/** Retry pass: deliver pending messages (incl. anything past its deadline). Runs on a timer. */
export function flushAll(db: Database, mk: MkInjector = defaultMk, now: () => number = () => Date.now()): void {
  for (const { id } of db.query<{ id: string }, []>("SELECT id FROM channels WHERE group_name IS NOT NULL").all()) {
    deliverRoom(db, id, "", mk, now);
  }
}
