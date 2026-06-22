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
      created_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS channels (
      id TEXT PRIMARY KEY, name TEXT, group_name TEXT,
      next_seq INTEGER NOT NULL DEFAULT 1, created_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS chan_group ON channels(group_name) WHERE group_name IS NOT NULL;
    CREATE TABLE IF NOT EXISTS memberships (
      channel_id TEXT, agent_id TEXT,
      pane TEXT, tmux_socket TEXT, status TEXT NOT NULL DEFAULT 'online',
      kind TEXT NOT NULL DEFAULT 'claude',
      PRIMARY KEY (channel_id, agent_id)
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, seq INTEGER NOT NULL,
      sender_id TEXT NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL,
      content_json TEXT NOT NULL, in_reply_to TEXT, to_json TEXT, ts INTEGER NOT NULL,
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
  `);
  // Idempotent upgrades for pre-existing tables (SQLite has no ADD COLUMN IF NOT EXISTS).
  try { db.exec("ALTER TABLE messages ADD COLUMN to_json TEXT"); } catch { /* column already exists */ }
  // Existing members predate kinds → default 'claude' (the original tmux/Claude pane member).
  try { db.exec("ALTER TABLE memberships ADD COLUMN kind TEXT NOT NULL DEFAULT 'claude'"); } catch { /* column already exists */ }
  // goose-acp members carry an ACP serve endpoint + handshake ids instead of a pane (NULL for pane members).
  try { db.exec("ALTER TABLE memberships ADD COLUMN endpoint TEXT"); } catch { /* column already exists */ }
  try { db.exec("ALTER TABLE memberships ADD COLUMN connection_id TEXT"); } catch { /* column already exists */ }
  try { db.exec("ALTER TABLE memberships ADD COLUMN session_id TEXT"); } catch { /* column already exists */ }
}
