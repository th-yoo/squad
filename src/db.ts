import { Database } from "bun:sqlite";

export function openDb(path: string): Database {
  const db = new Database(path);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");
  migrate(db);
  return db;
}

function migrate(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY, name TEXT, description TEXT, card_json TEXT,
      session_id TEXT, token_hash TEXT,
      auto_spawn INTEGER NOT NULL DEFAULT 1,
      spawn_disabled INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS channels (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT,
      dm_key TEXT UNIQUE, next_seq INTEGER NOT NULL DEFAULT 1,
      turn_budget INTEGER NOT NULL,
      group_name TEXT, master_id TEXT,
      created_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS chan_group ON channels(group_name) WHERE group_name IS NOT NULL;
    CREATE TABLE IF NOT EXISTS memberships (
      channel_id TEXT, agent_id TEXT, PRIMARY KEY (channel_id, agent_id)
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, seq INTEGER NOT NULL,
      sender_id TEXT NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL,
      content_json TEXT NOT NULL, in_reply_to TEXT, ts INTEGER NOT NULL,
      UNIQUE (channel_id, seq)
    );
    CREATE INDEX IF NOT EXISTS msg_chan_seq ON messages (channel_id, seq);
    CREATE TABLE IF NOT EXISTS cursors (
      channel_id TEXT, agent_id TEXT, last_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (channel_id, agent_id)
    );
    CREATE TABLE IF NOT EXISTS delivered (
      channel_id TEXT, agent_id TEXT, last_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (channel_id, agent_id)
    );
    CREATE TABLE IF NOT EXISTS spawn_runs (
      id TEXT PRIMARY KEY, agent_id TEXT, pid INTEGER, wake_set_json TEXT,
      started_at INTEGER, ended_at INTEGER, exit_code INTEGER, status TEXT, error TEXT
    );
    CREATE INDEX IF NOT EXISTS sr_agent ON spawn_runs (agent_id, status);
    CREATE UNIQUE INDEX IF NOT EXISTS sr_one_running ON spawn_runs (agent_id) WHERE status = 'running';
  `);
  // Idempotent upgrade for a pre-existing channels table (no-op on a fresh db).
  for (const col of ["group_name TEXT", "master_id TEXT"]) {
    try { db.exec(`ALTER TABLE channels ADD COLUMN ${col}`); } catch { /* column already exists */ }
  }
}
