import type { Database } from "bun:sqlite";
import { unreadFrom } from "./messages.ts";
import { getDelivered, setDelivered } from "./registry.ts";
import { setMembershipAcp, markMemberOffline, type RecipientInfo } from "./channels.ts";
import { fmt, FEED_CAP } from "./feed.ts";

/**
 * goose-acp delivery — fully decoupled from the tmux/pane path. A goose-acp member is an ACP session on
 * a `goose serve` (HTTP, JSON-RPC at POST /acp); we deliver by `session/prompt`, which delivers the text
 * AND runs a turn (push + wake) regardless of goose's TUI state. The agent replies by running the
 * `squad` CLI from its `developer` shell. squad never reads goose's output (no SSE).
 *
 * deliverRoom (deliver.ts) peels goose-acp members off the top of its loop and calls acpDeliverMember;
 * the tmux delivery code below it is untouched. Delivery is ASYNC (off the synchronous deliver loop) so
 * HTTP latency never blocks the single-threaded server.
 */

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const ACP_TIMEOUT_MS = 10_000;
const secretHeader = (): Record<string, string> => {
  const k = process.env.GOOSE_SERVER__SECRET_KEY; // goose serve auth (only if the server set it)
  return k ? { "X-Secret-Key": k } : {};
};

/** in-flight goose-acp deliveries, keyed `${channelId}:${agentId}` — module scope so it persists across
 *  deliverRoom/flushAll calls and a 1.5s flush can't double-fire a member whose POST is still pending. */
const inFlightAcp = new Set<string>();

/** Handshake a `goose serve`: initialize → Acp-Connection-Id; session/new(cwd, developer) → sessionId.
 *  Returns null on any failure (caller surfaces a clean error). Used at join time (http.ts). */
export async function acpHandshake(
  endpoint: string, cwd: string, fetchImpl: FetchLike = fetch,
): Promise<{ connId: string; sessionId: string } | null> {
  try {
    const init = await fetchImpl(`${endpoint}/acp`, {
      method: "POST",
      headers: { "content-type": "application/json", ...secretHeader() },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", clientCapabilities: {} } }),
      signal: AbortSignal.timeout(ACP_TIMEOUT_MS),
    });
    if (!init.ok) return null;
    const connId = init.headers.get("Acp-Connection-Id");
    if (!connId) return null;
    const sess = await fetchImpl(`${endpoint}/acp`, {
      method: "POST",
      headers: { "content-type": "application/json", "Acp-Connection-Id": connId, ...secretHeader() },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd, meta: { enabledExtensions: [{ name: "developer", type: "platform" }] } } }),
      signal: AbortSignal.timeout(ACP_TIMEOUT_MS),
    });
    if (!sess.ok) return null;
    const sessionId = ((await sess.json()) as any)?.result?.sessionId ?? sess.headers.get("Acp-Session-Id");
    return sessionId ? { connId, sessionId } : null;
  } catch { return null; } // network/timeout
}

/** Deliver one text block to a goose-acp session: POST session/prompt (atomic deliver + wake). 2xx = ok. */
export async function acpPrompt(
  endpoint: string, connId: string, sessionId: string, text: string, fetchImpl: FetchLike = fetch,
): Promise<boolean> {
  try {
    const r = await fetchImpl(`${endpoint}/acp`, {
      method: "POST",
      headers: { "content-type": "application/json", "Acp-Connection-Id": connId, "Acp-Session-Id": sessionId, ...secretHeader() },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text }] } }),
      signal: AbortSignal.timeout(ACP_TIMEOUT_MS),
    });
    return r.ok;
  } catch { return false; } // network/timeout
}

/**
 * Peeled off by deliverRoom for a goose-acp member. Duplicates the watermark/feed scaffolding ON PURPOSE
 * (≈4 lines) so deliver.ts's tmux body stays untouched. Fires the async POST without blocking the caller.
 * Returns the in-flight Promise (for tests to await); undefined when it skips (caught-up / in-flight).
 */
export function acpDeliverMember(
  db: Database, channelId: string, m: RecipientInfo, top: number, room: string, fetchImpl: FetchLike = fetch,
): Promise<void> | undefined {
  if (m.status !== "online") return;
  if (!m.endpoint || !m.connId || !m.sessionId) return;            // not fully handshaked — nothing to push to
  const d = getDelivered(db, channelId, m.agentId);
  if (d >= top) return;                                            // caught up
  const visible = unreadFrom(db, channelId, m.agentId, d);         // visibility-filtered (--to)
  if (visible.length === 0) { setDelivered(db, channelId, m.agentId, top); return; } // invisible tail → advance, skip
  const key = `${channelId}:${m.agentId}`;
  if (inFlightAcp.has(key)) return;                                // a POST is pending → don't double-fire
  const feed = visible.slice(0, FEED_CAP);
  const advanceTo = feed.length === visible.length ? top : feed[feed.length - 1]!.seq;
  const text = fmt(room, feed, m.agentId);
  inFlightAcp.add(key);                                            // sync, BEFORE the first await → flush-safe
  return deliverAcp(db, channelId, m.agentId, m.endpoint, m.connId, m.sessionId, text, advanceTo, key, fetchImpl);
}

async function deliverAcp(
  db: Database, channelId: string, agentId: string,
  endpoint: string, connId: string, sessionId: string,
  text: string, advanceTo: number, key: string, fetchImpl: FetchLike,
): Promise<void> {
  try {
    const ok = await acpPrompt(endpoint, connId, sessionId, text, fetchImpl);
    if (ok) setDelivered(db, channelId, agentId, advanceTo);       // advance ONLY on confirmed success
    else markMemberOffline(db, channelId, agentId);               // observable; un-advanced watermark → flush retries after re-join
    // ponytail: MVP marks offline on failure; auto-reinit is deferred — a re-handshake makes a FRESH
    // session that loses the member's onboarded identity (and session-env identity injection is
    // unverified, F-Y5), so re-`squad goose --serve` (which re-handshakes WITH cwd + re-onboards) is
    // the recovery path. Add auto-reinit here once identity-persistence-across-session is confirmed.
  } finally { inFlightAcp.delete(key); }                           // runs even on throw (no orphaned key)
}

// test-only: clear the in-flight guard between scenarios (production never needs this — `finally` clears it).
export function _resetInFlightAcp(): void { inFlightAcp.clear(); }
