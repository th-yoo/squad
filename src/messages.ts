import type { Database } from "bun:sqlite";
import type { Message, NewMessage } from "./types.ts";

export class CrossChannelIdError extends Error {}

function rowToMessage(r: any): Message {
  return {
    id: r.id, channelId: r.channel_id, seq: r.seq, senderId: r.sender_id, ts: r.ts,
    role: r.role, kind: r.kind, content: JSON.parse(r.content_json), inReplyTo: r.in_reply_to,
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
    const res = db.run(
      `INSERT INTO messages (id, channel_id, seq, sender_id, role, kind, content_json, in_reply_to, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
      [m.id, m.channelId, ch.next_seq, m.senderId, m.role, m.kind,
       JSON.stringify(m.content), m.inReplyTo ?? null, m.ts]);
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

/** Canonical unread (spec §5.1): seq > since AND not the agent's own messages. */
export function unreadFrom(db: Database, channelId: string, agentId: string, sinceSeq: number): Message[] {
  return db.query<any, [string, number, string]>(
    "SELECT * FROM messages WHERE channel_id=? AND seq > ? AND sender_id != ? ORDER BY seq")
    .all(channelId, sinceSeq, agentId).map(rowToMessage);
}
