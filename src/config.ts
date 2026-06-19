import { homedir } from "node:os";

export interface Config {
  home: string; bind: string; port: number; dbPath: string;
  inboxPeek: number; retentionDays: number; retainMin: number; flushMs: number;
}

function num(v: string | undefined, d: number): number {
  if (v === undefined || v === "") return d;
  const n = Number(v); return Number.isFinite(n) ? n : d;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const home = env.SQUAD_HOME ?? `${env.HOME ?? homedir()}/.squad`;
  return {
    home,
    bind: env.SQUAD_BIND ?? "127.0.0.1",
    port: num(env.SQUAD_PORT, 4319),
    dbPath: env.SQUAD_DB_PATH ?? `${home}/squad.db`,
    inboxPeek: num(env.SQUAD_INBOX_PEEK, 20),
    retentionDays: num(env.SQUAD_RETENTION_DAYS, 0),
    retainMin: num(env.SQUAD_RETAIN_MIN, 100),
    flushMs: num(env.SQUAD_FLUSH_MS, 1500),
  };
}
