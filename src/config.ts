import { homedir } from "node:os";

export interface Config {
  home: string; bind: string; port: number; dbPath: string;
  workdirRoot: string; maxConcurrentSlaves: number; turnBudget: number;
  pokeFallbackMs: number; spawnRetries: number; spawnTimeoutMs: number;
  drainGraceMs: number; inboxPeek: number; retentionDays: number; retainMin: number;
  claudeBin: string; permissionMode: string; allowedTools: string[]; envDenylist: string[];
}

function num(v: string | undefined, d: number): number {
  if (v === undefined || v === "") return d;
  const n = Number(v); return Number.isFinite(n) ? n : d;
}
function list(v: string | undefined, d: string[]): string[] {
  if (v === undefined || v === "") return d;
  return v.split(",").map((s) => s.trim()).filter(Boolean);
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const home = env.SQUAD_HOME ?? `${env.HOME ?? homedir()}/.squad`;
  return {
    home,
    bind: env.SQUAD_BIND ?? "127.0.0.1",
    port: num(env.SQUAD_PORT, 4319),
    dbPath: env.SQUAD_DB_PATH ?? `${home}/squad.db`,
    // v2 open-localhost: default to "/" so slaves self-registering from ANY repo pass the cwd
    // check (validateAgentCard strips the trailing slash → root="" → any absolute cwd allowed).
    // The env denylist + tool allowlist still apply. Set SQUAD_WORKDIR_ROOT to tighten.
    workdirRoot: env.SQUAD_WORKDIR_ROOT ?? "/",
    maxConcurrentSlaves: num(env.SQUAD_MAX_CONCURRENT_SLAVES, 4),
    turnBudget: num(env.SQUAD_TURN_BUDGET, 20),
    pokeFallbackMs: num(env.SQUAD_POKE_FALLBACK_MS, 30_000),
    spawnRetries: num(env.SQUAD_SPAWN_RETRIES, 2),
    spawnTimeoutMs: num(env.SQUAD_SPAWN_TIMEOUT_MS, 600_000),
    drainGraceMs: num(env.SQUAD_DRAIN_GRACE_MS, 30_000),
    inboxPeek: num(env.SQUAD_INBOX_PEEK, 20),
    retentionDays: num(env.SQUAD_RETENTION_DAYS, 0),
    retainMin: num(env.SQUAD_RETAIN_MIN, 100),
    claudeBin: env.SQUAD_CLAUDE_BIN ?? "claude",
    permissionMode: env.SQUAD_PERMISSION_MODE ?? "",
    allowedTools: list(env.SQUAD_ALLOWED_TOOLS, ["Read", "Write", "Edit", "Bash", "Glob", "Grep"]),
    envDenylist: list(env.SQUAD_ENV_DENYLIST, ["LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", "PATH"]),
  };
}
