import type { Database } from "bun:sqlite";
import * as ch from "./channels.ts";
import * as msg from "./messages.ts";
import { getDelivered, setDelivered } from "./registry.ts";
import { tmuxInjector, isCalibrated, type Injector } from "./pty.ts";
import { fmt, FEED_CAP } from "./feed.ts";
import { acpDeliverMember, type FetchLike } from "./acp.ts";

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

const DEADLINE_MS = 4000; // a not-ready-but-not-busy box (stale/dirty/half-typed read) — force after this
// ponytail: a DEFINITIVELY busy pane (model generating) defers up to this — long enough to outlast a
// normal turn so we never force keystrokes into one (on goose that garbles: bracketed paste isn't
// accepted mid-generation). It's only a backstop against a stuck/stale "busy" read. Raise if real
// turns routinely exceed it; the proper fix for very long turns is an HTTP/serve adapter, not scraping.
const BUSY_DEADLINE_MS = 60_000;

function groupNameOf(db: Database, channelId: string): string {
  return db.query<{ group_name: string }, [string]>("SELECT group_name FROM channels WHERE id=?").get(channelId)?.group_name ?? channelId;
}

/**
 * Deliver `channelId`'s unread to every online member with a live pane (excluding `senderId`;
 * "" excludes nobody, used by the flush loop).
 */
export function deliverRoom(
  db: Database, channelId: string, senderId: string,
  mk: MkInjector = defaultMk, now: () => number = () => Date.now(),
  fetchImpl: FetchLike = fetch,
): void {
  const top = ch.maxSeq(db, channelId);
  if (top === 0) return;
  const room = groupNameOf(db, channelId);
  for (const m of ch.recipientInfos(db, channelId, senderId)) {
    // goose-acp: not a pane — peel off to the decoupled async ACP path BEFORE the tmux code below
    // (which the rest of this loop leaves byte-for-byte unchanged).
    if (m.kind === "goose-acp") { void acpDeliverMember(db, channelId, m, top, room, fetchImpl); continue; }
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
export function flushAll(db: Database, mk: MkInjector = defaultMk, now: () => number = () => Date.now(), fetchImpl: FetchLike = fetch): void {
  for (const { id } of db.query<{ id: string }, []>("SELECT id FROM channels WHERE group_name IS NOT NULL").all()) {
    deliverRoom(db, id, "", mk, now, fetchImpl);
  }
}
