import { loadConfig, type Config } from "./config.ts";
import { openDb } from "./db.ts";
import { Sse } from "./sse.ts";
import { buildApp } from "./http.ts";
import { mcpMount } from "./mcp.ts";
import { pruneOld } from "./retention.ts";
import { homeFrom, writeRunFiles, clearRunFiles } from "./serverLifecycle.ts";
import { mkdirSync } from "node:fs";

export async function boot(cfg: Config) {
  const home = homeFrom(process.env);
  mkdirSync(home.dir, { recursive: true });
  const db = openDb(cfg.dbPath);
  const serverUrl = `http://${cfg.bind}:${cfg.port}`;

  const sse = new Sse();
  const app = buildApp({ db, cfg: { ...cfg }, sse });
  // Live members (Pattern 1) connect here as MCP clients; REST + Bash(squad:*) stay as-is.
  const handleMcp = mcpMount({ db, cfg: { ...cfg }, sse, now: () => Date.now() });
  const fetch = (req: Request): Promise<Response> =>
    new URL(req.url).pathname.startsWith("/mcp") ? handleMcp(req) : app(req);

  let server;
  try {
    server = Bun.serve({ hostname: cfg.bind, port: cfg.port, fetch, idleTimeout: 0 });
  } catch {
    // single-flight loser: another daemon already bound the port. Exit cleanly; the winner serves.
    console.error(`squad daemon: ${serverUrl} already in use — another daemon is running. exiting.`);
    db.close();
    process.exit(0);
  }
  writeRunFiles(home, cfg.port, process.pid);
  console.log(`squad-server on ${serverUrl} (home ${home.dir})`);

  if (cfg.retentionDays > 0) setInterval(() => pruneOld(db, cfg, Date.now()), 3600_000);

  const shutdown = async () => {
    server.stop();
    clearRunFiles(home);
    db.close();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  return { server, db };
}

if (import.meta.main) { await boot(loadConfig()); }
