import type { Database } from "bun:sqlite";
import { normalizeId, type MemberKind } from "./types.ts";
import { setCursor, setDelivered } from "./registry.ts";

export interface RecipientInfo {
  agentId: string; pane: string | null; socket: string | null; status: string; kind: string;
  endpoint: string | null; connId: string | null; sessionId: string | null; // goose-acp: ACP serve target + handshake ids
}

export function maxSeq(db: Database, channelId: string): number {
  const r = db.query<{ next_seq: number }, [string]>(
    "SELECT next_seq FROM channels WHERE id=?").get(channelId);
  return r ? r.next_seq - 1 : 0;
}

/** Seat an agent in a room (no pane). New members start caught-up (backfill=false) — they only see
 *  post-join messages. Idempotent: a re-add does not reset cursors. */
export function addMember(db: Database, channelId: string, agentId: string, backfill: boolean): void {
  const id = normalizeId(agentId);
  const res = db.run("INSERT INTO memberships (channel_id, agent_id) VALUES (?, ?) ON CONFLICT DO NOTHING", [channelId, id]);
  if (res.changes === 0) return; // already a member; don't reset cursors
  const start = backfill ? 0 : maxSeq(db, channelId);
  setCursor(db, channelId, id, start);
  setDelivered(db, channelId, id, start);
}

/** Register/refresh the tmux pane of a member (room.join). Call addMember first so cursors are seeded;
 *  this UPSERT only sets pane/socket and flips the seat back online. */
export function setMembershipPane(db: Database, channelId: string, agentId: string, pane: string | null, socket: string | null, kind: MemberKind = "claude"): void {
  db.run(
    `INSERT INTO memberships (channel_id, agent_id, pane, tmux_socket, status, kind) VALUES (?, ?, ?, ?, 'online', ?)
     ON CONFLICT(channel_id, agent_id) DO UPDATE SET pane=excluded.pane, tmux_socket=excluded.tmux_socket, status='online', kind=excluded.kind`,
    [channelId, normalizeId(agentId), pane, socket, kind]);
}

/** pane → agent id, for CLI identity resolution (GET /whoami). A pane is agent-wide, so one online row. */
export function agentForPane(db: Database, pane: string): string | null {
  const r = db.query<{ agent_id: string }, [string]>(
    "SELECT agent_id FROM memberships WHERE pane=? AND status='online' LIMIT 1").get(pane);
  return r?.agent_id ?? null;
}

/** Mark every seat sharing a (dead) pane offline. */
export function markPaneOffline(db: Database, pane: string): void {
  db.run("UPDATE memberships SET status='offline' WHERE pane=?", [pane]);
}

/** Mark one member offline by (channel, agent). For non-pane members (goose-acp) where markPaneOffline
 *  — keyed on `pane` — can't match a NULL pane. */
export function markMemberOffline(db: Database, channelId: string, agentId: string): void {
  db.run("UPDATE memberships SET status='offline' WHERE channel_id=? AND agent_id=?", [channelId, normalizeId(agentId)]);
}

/** Seat a goose-acp member: an ACP session on a `goose serve` (no pane). Stores the endpoint + the
 *  handshake ids and flips the seat online. Call addMember first so cursors are seeded. */
export function setMembershipAcp(db: Database, channelId: string, agentId: string, endpoint: string, connId: string, sessionId: string): void {
  db.run(
    `INSERT INTO memberships (channel_id, agent_id, status, kind, endpoint, connection_id, session_id)
       VALUES (?, ?, 'online', 'goose-acp', ?, ?, ?)
     ON CONFLICT(channel_id, agent_id) DO UPDATE SET status='online', kind='goose-acp',
       endpoint=excluded.endpoint, connection_id=excluded.connection_id, session_id=excluded.session_id`,
    [channelId, normalizeId(agentId), endpoint, connId, sessionId]);
}

// Remove a member and cascade its channel-scoped rows (no FK declarations → manual).
export function removeMember(db: Database, channelId: string, agentId: string): void {
  const id = normalizeId(agentId);
  db.transaction(() => {
    db.run("DELETE FROM memberships WHERE channel_id=? AND agent_id=?", [channelId, id]);
    db.run("DELETE FROM cursors WHERE channel_id=? AND agent_id=?", [channelId, id]);
    db.run("DELETE FROM delivered WHERE channel_id=? AND agent_id=?", [channelId, id]);
  })();
}

export function isMember(db: Database, channelId: string, agentId: string): boolean {
  return !!db.query<{ x: number }, [string, string]>(
    "SELECT 1 x FROM memberships WHERE channel_id=? AND agent_id=?").get(channelId, agentId);
}

export function recipients(db: Database, channelId: string): string[] {
  return db.query<{ agent_id: string }, [string]>(
    "SELECT agent_id FROM memberships WHERE channel_id=?").all(channelId).map((r) => r.agent_id);
}

/** Members of a room (excluding `excludeSenderId`; "" excludes nobody), with their pane/socket/status. */
export function recipientInfos(db: Database, channelId: string, excludeSenderId: string): RecipientInfo[] {
  return db.query<any, [string, string]>(
    `SELECT agent_id, pane, tmux_socket, status, kind, endpoint, connection_id, session_id FROM memberships
      WHERE channel_id=? AND agent_id != ?`).all(channelId, excludeSenderId)
    .map((r) => ({
      agentId: r.agent_id, pane: r.pane, socket: r.tmux_socket, status: r.status, kind: r.kind ?? "claude",
      endpoint: r.endpoint ?? null, connId: r.connection_id ?? null, sessionId: r.session_id ?? null,
    }));
}
