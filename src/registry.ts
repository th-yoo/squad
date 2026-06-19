import type { Database } from "bun:sqlite";
import { validateAgentCard, normalizeId, type AgentCard } from "./types.ts";

export interface AgentRow { id: string; name: string; card: AgentCard; }

export function registerAgent(db: Database, input: unknown): { card: AgentCard } {
  const card = validateAgentCard(input);
  db.run(
    `INSERT INTO agents (id, name, description, card_json, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name=excluded.name, description=excluded.description, card_json=excluded.card_json`,
    [card.id, card.name, card.description ?? null, JSON.stringify(card), Date.now()],
  );
  return { card };
}

export function getAgent(db: Database, id: string): AgentRow | null {
  const r = db.query<any, [string]>("SELECT * FROM agents WHERE id=?").get(id);
  if (!r) return null;
  return { id: r.id, name: r.name, card: JSON.parse(r.card_json) };
}

export function listAgents(db: Database): AgentRow[] {
  return db.query<{ id: string }, []>("SELECT id FROM agents ORDER BY id").all()
    .map((r) => getAgent(db, r.id)!);
}

/**
 * Rename an agent id everywhere it's a key — agents, memberships, cursors, delivered — atomically
 * (also patches card.id/name). Message history (sender_id) is left as-is.
 * Throws if `oldId` is absent or `newId` already exists.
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
    db.run("UPDATE cursors SET agent_id=? WHERE agent_id=?", [newId, oldId]);
    db.run("UPDATE delivered SET agent_id=? WHERE agent_id=?", [newId, oldId]);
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
