import type { Database } from "bun:sqlite";

export interface Group { channelId: string; name: string; }

const GROUP_RE = /^[a-z0-9_-]+$/;
function normGroup(name: string): string {
  const n = String(name).toLowerCase();
  if (!GROUP_RE.test(n)) throw new Error(`invalid group name: ${JSON.stringify(name)}`);
  return n;
}

/** Create-or-join a room. Idempotent: a re-create on the deterministic id/group_name is a no-op. */
export function createGroup(db: Database, name: string): Group {
  const n = normGroup(name);
  const id = `group_${n}`;
  db.run(
    `INSERT INTO channels (id, name, group_name, next_seq, created_at)
     VALUES (?, ?, ?, 1, ?) ON CONFLICT DO NOTHING`,
    [id, n, n, Date.now()]);
  return getGroup(db, n)!;
}

function rowToGroup(r: any): Group { return { channelId: r.id, name: r.group_name }; }

export function getGroup(db: Database, name: string): Group | null {
  const r = db.query<any, [string]>("SELECT * FROM channels WHERE group_name=?").get(normGroup(name));
  return r ? rowToGroup(r) : null;
}
export function resolveGroupId(db: Database, name: string): string | null {
  return db.query<{ id: string }, [string]>("SELECT id FROM channels WHERE group_name=?").get(normGroup(name))?.id ?? null;
}
export function listGroups(db: Database): Array<{ name: string; members: string[] }> {
  return db.query<any, []>("SELECT id, group_name FROM channels WHERE group_name IS NOT NULL ORDER BY group_name").all()
    .map((r) => ({
      name: r.group_name,
      members: db.query<{ agent_id: string }, [string]>("SELECT agent_id FROM memberships WHERE channel_id=?").all(r.id).map((m) => m.agent_id),
    }));
}

// Delete a room and cascade every channel-scoped table (no FK declarations → manual). Children
// before the channels row. Returns the member ids that were removed.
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
