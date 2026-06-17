import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { validateAgentCard, normalizeId, type AgentCard, type ValidationCfg } from "./types.ts";

export interface AgentRow {
  id: string; name: string; autoSpawn: boolean; spawnDisabled: boolean;
  sessionId: string | null; tokenHash: string | null; card: AgentCard;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export function registerAgent(db: Database, cfg: ValidationCfg, input: unknown): { card: AgentCard; token: string } {
  const card = validateAgentCard(input, cfg);
  const token = randomUUID();
  const tokenHash = sha256(token);
  db.run(
    `INSERT INTO agents (id, name, description, card_json, session_id, token_hash, auto_spawn, spawn_disabled, created_at)
     VALUES (?, ?, ?, ?, NULL, ?, ?, 0, ?)
     ON CONFLICT(id) DO UPDATE SET
       name=excluded.name, description=excluded.description, card_json=excluded.card_json,
       token_hash=excluded.token_hash, auto_spawn=excluded.auto_spawn, spawn_disabled=0`,
    [card.id, card.name, card.description ?? null, JSON.stringify(card), tokenHash,
     card.autoSpawn ? 1 : 0, Date.now()],
  );
  return { card, token };
}

export function resetToken(db: Database, agentId: string): string | null {
  if (!getAgent(db, agentId)) return null;
  const token = randomUUID();
  db.run("UPDATE agents SET token_hash=? WHERE id=?", [sha256(token), agentId]);
  return token;
}

export function verifyToken(db: Database, token: string): string | null {
  const row = db.query<{ id: string }, [string]>(
    "SELECT id FROM agents WHERE token_hash=?").get(sha256(token));
  return row?.id ?? null;
}

export function getAgent(db: Database, id: string): AgentRow | null {
  const r = db.query<any, [string]>("SELECT * FROM agents WHERE id=?").get(id);
  if (!r) return null;
  return {
    id: r.id, name: r.name, autoSpawn: !!r.auto_spawn, spawnDisabled: !!r.spawn_disabled,
    sessionId: r.session_id, tokenHash: r.token_hash, card: JSON.parse(r.card_json),
  };
}

export function listAgents(db: Database): AgentRow[] {
  return db.query<{ id: string }, []>("SELECT id FROM agents ORDER BY id").all()
    .map((r) => getAgent(db, r.id)!);
}

export function getSessionId(db: Database, id: string): string | null {
  return db.query<{ session_id: string | null }, [string]>(
    "SELECT session_id FROM agents WHERE id=?").get(id)?.session_id ?? null;
}
export function setSessionId(db: Database, id: string, sessionId: string): void {
  db.run("UPDATE agents SET session_id=? WHERE id=?", [sessionId, id]);
}
export function setSpawnDisabled(db: Database, id: string, disabled: boolean): void {
  db.run("UPDATE agents SET spawn_disabled=? WHERE id=?", [disabled ? 1 : 0, id]);
}

/**
 * Rename an agent id everywhere it's a key — agents, memberships, channels.master_id, cursors,
 * delivered, spawn_runs — atomically (also patches card.id/name). Message history (sender_id) is
 * left as-is. Throws if `oldId` is absent or `newId` already exists.
 */
export function renameAgent(db: Database, oldRaw: string, newRaw: string): void {
  const oldId = normalizeId(oldRaw);
  const newId = normalizeId(newRaw);
  if (oldId === newId) return;
  const row = db.query<{ card_json: string }, [string]>("SELECT card_json FROM agents WHERE id=?").get(oldId);
  if (!row) throw new Error(`no such agent: ${oldId}`);
  if (db.query<{ id: string }, [string]>("SELECT id FROM agents WHERE id=?").get(newId)) {
    throw new Error(`agent id already exists: ${newId}`);
  }
  const card = JSON.parse(row.card_json);
  card.id = newId;
  if (card.name === oldId) card.name = newId;
  db.transaction(() => {
    db.run("UPDATE agents SET id=?, card_json=? WHERE id=?", [newId, JSON.stringify(card), oldId]);
    db.run("UPDATE memberships SET agent_id=? WHERE agent_id=?", [newId, oldId]);
    db.run("UPDATE channels SET master_id=? WHERE master_id=?", [newId, oldId]);
    db.run("UPDATE cursors SET agent_id=? WHERE agent_id=?", [newId, oldId]);
    db.run("UPDATE delivered SET agent_id=? WHERE agent_id=?", [newId, oldId]);
    db.run("UPDATE spawn_runs SET agent_id=? WHERE agent_id=?", [newId, oldId]);
  })();
}

function getSeq(db: Database, table: "cursors" | "delivered", c: string, a: string): number {
  const r = db.query<{ last_seq: number }, [string, string]>(
    `SELECT last_seq FROM ${table} WHERE channel_id=? AND agent_id=?`).get(c, a);
  return r?.last_seq ?? 0;
}
function setSeq(db: Database, table: "cursors" | "delivered", c: string, a: string, seq: number): void {
  db.run(
    `INSERT INTO ${table} (channel_id, agent_id, last_seq) VALUES (?, ?, ?)
     ON CONFLICT(channel_id, agent_id) DO UPDATE SET last_seq=excluded.last_seq`,
    [c, a, seq]);
}
export const getCursor = (db: Database, c: string, a: string) => getSeq(db, "cursors", c, a);
export const setCursor = (db: Database, c: string, a: string, s: number) => setSeq(db, "cursors", c, a, s);
export const getDelivered = (db: Database, c: string, a: string) => getSeq(db, "delivered", c, a);
export const setDelivered = (db: Database, c: string, a: string, s: number) => setSeq(db, "delivered", c, a, s);
