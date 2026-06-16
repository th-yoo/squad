import type { Database } from "bun:sqlite";

export interface RetentionCfg { retentionDays: number; retainMin: number; }

/** spec §8 retention: delete messages older than cutoff, keeping the latest retainMin per channel. */
export function pruneOld(db: Database, cfg: RetentionCfg, now: number): { messagesDeleted: number; spawnRunsDeleted: number } {
  if (cfg.retentionDays <= 0) return { messagesDeleted: 0, spawnRunsDeleted: 0 };
  const cutoff = now - cfg.retentionDays * 86400_000;
  let messagesDeleted = 0;
  for (const c of db.query<{ id: string; next_seq: number }, []>("SELECT id, next_seq FROM channels").all()) {
    const keepAtOrBelow = (c.next_seq - 1) - cfg.retainMin; // delete seq <= this (keeps newest retainMin)
    if (keepAtOrBelow <= 0) continue;
    messagesDeleted += db.run(
      "DELETE FROM messages WHERE channel_id=? AND seq <= ? AND ts < ?", [c.id, keepAtOrBelow, cutoff]).changes;
  }
  const spawnRunsDeleted = db.run(
    "DELETE FROM spawn_runs WHERE status != 'running' AND ended_at IS NOT NULL AND ended_at < ?", [cutoff]).changes;
  return { messagesDeleted, spawnRunsDeleted };
}
