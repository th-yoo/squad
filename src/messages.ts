import type { Database } from "bun:sqlite";
import type { Message, NewMessage } from "./types.ts";
import { normalizeId } from "./types.ts";

export class CrossChannelIdError extends Error {}

function rowToMessage(r: any): Message {
  return {
    id: r.id, channelId: r.channel_id, seq: r.seq, senderId: r.sender_id, ts: r.ts,
    role: r.role, kind: r.kind, content: JSON.parse(r.content_json), inReplyTo: r.in_reply_to,
    to: r.to_json ? JSON.parse(r.to_json) : null,
  };
}

export function getMessageById(db: Database, id: string): Message | null {
  const r = db.query<any, [string]>("SELECT * FROM messages WHERE id=?").get(id);
  return r ? rowToMessage(r) : null;
}

/** Append with per-channel monotonic seq; idempotent on message id (spec §5.2/5.3). */
export function appendMessage(db: Database, m: NewMessage): Message {
  const tx = db.transaction(() => {
    const ch = db.query<{ next_seq: number }, [string]>(
      "SELECT next_seq FROM channels WHERE id=?").get(m.channelId);
    if (!ch) throw new Error(`no such channel: ${m.channelId}`);
    // normalize the recipient subset here (don't trust callers — tests call appendMessage directly)
    const toJson = m.to?.length ? JSON.stringify(m.to.map(normalizeId)) : null;
    const res = db.run(
      `INSERT INTO messages (id, channel_id, seq, sender_id, role, kind, content_json, in_reply_to, to_json, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
      [m.id, m.channelId, ch.next_seq, m.senderId, m.role, m.kind,
       JSON.stringify(m.content), m.inReplyTo ?? null, toJson, m.ts]);
    if (res.changes === 1) {
      db.run("UPDATE channels SET next_seq = next_seq + 1 WHERE id=?", [m.channelId]);
    }
    const existing = getMessageById(db, m.id)!;
    if (existing.channelId !== m.channelId) throw new CrossChannelIdError(m.id);
    return existing;
  });
  return tx();
}

export function getSince(db: Database, channelId: string, sinceSeq: number): Message[] {
  return db.query<any, [string, number]>(
    "SELECT * FROM messages WHERE channel_id=? AND seq > ? ORDER BY seq").all(channelId, sinceSeq)
    .map(rowToMessage);
}

/**
 * Canonical unread: seq > since, not the agent's own, AND visible to the agent — a message is
 * visible iff it's a broadcast (`to_json IS NULL`) or the agent is in its `to` set. This single
 * filter scopes both the delivery feed (deliver.ts) and inbox (http.ts) for `--to` targeting.
 */
export function unreadFrom(db: Database, channelId: string, agentId: string, sinceSeq: number): Message[] {
  return db.query<any, [string, number, string, string]>(
    `SELECT * FROM messages WHERE channel_id=? AND seq > ? AND sender_id != ?
       AND (to_json IS NULL OR EXISTS (SELECT 1 FROM json_each(to_json) WHERE value = ?))
     ORDER BY seq`)
    .all(channelId, sinceSeq, agentId, agentId).map(rowToMessage);
}
