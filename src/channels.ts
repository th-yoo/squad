import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { normalizeId } from "./types.ts";
import { getCursor as _c, setCursor, setDelivered } from "./registry.ts";

export interface Channel { id: string; kind: "room" | "dm"; name: string | null; turnBudget: number; }
export interface RecipientInfo { agentId: string; autoSpawn: boolean; spawnDisabled: boolean; }

interface ChannelsCfg { turnBudget: number; }

function rowToChannel(r: any): Channel {
  return { id: r.id, kind: r.kind, name: r.name, turnBudget: r.turn_budget };
}

export function getChannel(db: Database, id: string): Channel | null {
  const r = db.query<any, [string]>("SELECT * FROM channels WHERE id=?").get(id);
  return r ? rowToChannel(r) : null;
}

export function maxSeq(db: Database, channelId: string): number {
  const r = db.query<{ next_seq: number }, [string]>(
    "SELECT next_seq FROM channels WHERE id=?").get(channelId);
  return r ? r.next_seq - 1 : 0;
}

export function createRoom(db: Database, cfg: ChannelsCfg, name: string, members: string[]): Channel {
  const id = `room_${randomUUID()}`;
  const tx = db.transaction(() => {
    db.run("INSERT INTO channels (id, kind, name, dm_key, next_seq, turn_budget, created_at) VALUES (?, 'room', ?, NULL, 1, ?, ?)",
      [id, name, cfg.turnBudget, Date.now()]);
    for (const m of members) addMember(db, id, m, false);
  });
  tx();
  return getChannel(db, id)!;
}

export function getOrCreateDm(db: Database, cfg: ChannelsCfg, a: string, b: string): Channel {
  const [x, y] = [normalizeId(a), normalizeId(b)].sort() as [string, string];
  const dmKey = `${x}|${y}`;
  const id = `dm_${dmKey}`;
  const tx = db.transaction(() => {
    db.run("INSERT INTO channels (id, kind, name, dm_key, next_seq, turn_budget, created_at) VALUES (?, 'dm', NULL, ?, 1, ?, ?) ON CONFLICT(dm_key) DO NOTHING",
      [id, dmKey, cfg.turnBudget, Date.now()]);
    addMember(db, id, x, false);
    addMember(db, id, y, false);
  });
  tx();
  return rowToChannel(db.query<any, [string]>("SELECT * FROM channels WHERE dm_key=?").get(dmKey));
}

export function addMember(db: Database, channelId: string, agentId: string, backfill: boolean): void {
  const id = normalizeId(agentId);
  const res = db.run("INSERT INTO memberships (channel_id, agent_id) VALUES (?, ?) ON CONFLICT DO NOTHING", [channelId, id]);
  if (res.changes === 0) return; // already a member; don't reset cursors
  const start = backfill ? 0 : maxSeq(db, channelId);
  setCursor(db, channelId, id, start);
  setDelivered(db, channelId, id, start);
}

// Remove a member and cascade its channel-scoped rows (no FK declarations → manual). If the member
// was the room's master, demote the room to masterless via a direct UPDATE (setMaster can't take null).
export function removeMember(db: Database, channelId: string, agentId: string): void {
  const id = normalizeId(agentId);
  db.transaction(() => {
    db.run("DELETE FROM memberships WHERE channel_id=? AND agent_id=?", [channelId, id]);
    db.run("DELETE FROM cursors WHERE channel_id=? AND agent_id=?", [channelId, id]);
    db.run("DELETE FROM delivered WHERE channel_id=? AND agent_id=?", [channelId, id]);
    db.run("UPDATE channels SET master_id=NULL WHERE id=? AND master_id=?", [channelId, id]);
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

export function recipientInfos(db: Database, channelId: string, excludeSenderId: string): RecipientInfo[] {
  return db.query<any, [string, string]>(
    `SELECT a.id agent_id, a.auto_spawn, a.spawn_disabled
       FROM memberships m JOIN agents a ON a.id = m.agent_id
      WHERE m.channel_id=? AND m.agent_id != ?`).all(channelId, excludeSenderId)
    .map((r) => ({ agentId: r.agent_id, autoSpawn: !!r.auto_spawn, spawnDisabled: !!r.spawn_disabled }));
}

/** Atomic per-channel budget gate (spec §7.4): returns true if a unit was charged. */
export function chargeTurnBudget(db: Database, channelId: string): boolean {
  return db.run("UPDATE channels SET turn_budget = turn_budget - 1 WHERE id=? AND turn_budget > 0",
    [channelId]).changes === 1;
}
export function grantBudget(db: Database, channelId: string, turns: number): void {
  db.run("UPDATE channels SET turn_budget = turn_budget + ? WHERE id=?", [turns, channelId]);
}
