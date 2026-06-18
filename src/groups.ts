import type { Database } from "bun:sqlite";
import { normalizeId } from "./types.ts";
import { addMember, type Channel } from "./channels.ts";

export interface Group { channelId: string; name: string; masterId: string | null; }
interface GroupsCfg { turnBudget: number; }

const GROUP_RE = /^[a-z0-9_-]+$/;
function normGroup(name: string): string {
  const n = String(name).toLowerCase();
  if (!GROUP_RE.test(n)) throw new Error(`invalid group name: ${JSON.stringify(name)}`);
  return n;
}

export function createGroup(db: Database, cfg: GroupsCfg, name: string, masterId: string | null): Group {
  const n = normGroup(name);
  const id = `group_${n}`;
  const master = masterId ? normalizeId(masterId) : null;
  const tx = db.transaction(() => {
    db.run(
      // bare ON CONFLICT (no column): the deterministic id `group_${n}` AND group_name are both
      // unique, so a re-create would otherwise raise the PRIMARY-KEY conflict that a
      // column-qualified `ON CONFLICT(group_name)` would NOT catch. Bare form = idempotent.
      `INSERT INTO channels (id, kind, name, group_name, master_id, next_seq, turn_budget, created_at)
       VALUES (?, 'room', ?, ?, ?, 1, ?, ?) ON CONFLICT DO NOTHING`,
      [id, n, n, master, cfg.turnBudget, Date.now()]);
    if (master) addMember(db, resolveGroupId(db, n)!, master, false);
  });
  tx();
  return getGroup(db, n)!;
}

function rowToGroup(r: any): Group { return { channelId: r.id, name: r.group_name, masterId: r.master_id }; }

export function getGroup(db: Database, name: string): Group | null {
  const r = db.query<any, [string]>("SELECT * FROM channels WHERE group_name=?").get(normGroup(name));
  return r ? rowToGroup(r) : null;
}
export function resolveGroupId(db: Database, name: string): string | null {
  return db.query<{ id: string }, [string]>("SELECT id FROM channels WHERE group_name=?").get(normGroup(name))?.id ?? null;
}
export function joinGroup(db: Database, name: string, agentId: string): void {
  const id = resolveGroupId(db, name);
  if (!id) throw new Error(`no such group: ${name}`);
  addMember(db, id, normalizeId(agentId), false);
}
export function setMaster(db: Database, name: string, agentId: string): void {
  const id = resolveGroupId(db, name);
  if (!id) throw new Error(`no such group: ${name}`);
  const a = normalizeId(agentId);
  db.run("UPDATE channels SET master_id=? WHERE id=?", [a, id]);
  addMember(db, id, a, false);
}
export function listGroups(db: Database): Array<{ name: string; masterId: string | null; members: string[] }> {
  return db.query<any, []>("SELECT id, group_name, master_id FROM channels WHERE group_name IS NOT NULL ORDER BY group_name").all()
    .map((r) => ({
      name: r.group_name, masterId: r.master_id,
      members: db.query<{ agent_id: string }, [string]>("SELECT agent_id FROM memberships WHERE channel_id=?").all(r.id).map((m) => m.agent_id),
    }));
}

// Delete a room and cascade every channel-scoped table (no FK declarations → manual). Children
// before the channels row; `spawn_runs` is agent-scoped (left to drain — spawnable() is false once
// memberships are gone). Returns the member ids that were removed (for orchestrator.forget).
export function deleteGroup(db: Database, name: string): string[] {
  const id = resolveGroupId(db, name);
  if (!id) return [];
  const members = db.query<{ agent_id: string }, [string]>(
    "SELECT agent_id FROM memberships WHERE channel_id=?").all(id).map((r) => r.agent_id);
  db.transaction(() => {
    db.run("DELETE FROM memberships WHERE channel_id=?", [id]);
    db.run("DELETE FROM cursors WHERE channel_id=?", [id]);
    db.run("DELETE FROM delivered WHERE channel_id=?", [id]);
    db.run("DELETE FROM messages WHERE channel_id=?", [id]);
    db.run("DELETE FROM channels WHERE id=?", [id]);
  })();
  return members;
}
