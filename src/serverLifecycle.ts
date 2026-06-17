import { existsSync, readFileSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";

export interface Home { dir: string; dbPath: string; portFile: string; pidFile: string; port: number; }

export function homeFrom(env: Record<string, string | undefined> = process.env): Home {
  const dir = env.SQUAD_HOME ?? `${env.HOME ?? homedir()}/.squad`;
  return {
    dir,
    dbPath: env.SQUAD_DB_PATH ?? `${dir}/squad.db`,
    portFile: `${dir}/server.port`,
    pidFile: `${dir}/server.pid`,
    port: env.SQUAD_PORT ? Number(env.SQUAD_PORT) : 4319,
  };
}

export function readRunningPort(home: Home): number | null {
  if (!existsSync(home.portFile)) return null;
  const n = Number(readFileSync(home.portFile, "utf8").trim());
  return Number.isFinite(n) ? n : null;
}
export function writeRunFiles(home: Home, port: number, pid: number): void {
  mkdirSync(home.dir, { recursive: true });
  writeFileSync(home.portFile, String(port));
  writeFileSync(home.pidFile, String(pid));
}
export function clearRunFiles(home: Home): void {
  for (const f of [home.portFile, home.pidFile]) { try { rmSync(f); } catch { /* gone */ } }
}

export interface EnsureDeps {
  probe(port: number): Promise<boolean>;
  start(): void;
  waitMs: number;
  sleep(ms: number): Promise<void>;
}

/** Discover the singleton; auto-start it (single-flight) and wait until healthy. Returns baseUrl. */
export async function ensureServer(home: Home, deps: EnsureDeps): Promise<string> {
  const port = readRunningPort(home) ?? home.port;
  const url = `http://127.0.0.1:${port}`;
  if (await deps.probe(port)) return url;
  deps.start();
  const deadline = Date.now() + deps.waitMs;
  // Date.now() is fine in app code (it is NOT a workflow script).
  while (Date.now() < deadline) {
    await deps.sleep(50);
    if (await deps.probe(port)) return url;
  }
  throw new Error(`squad daemon did not become healthy within ${deps.waitMs}ms`);
}
