import { loadConfig, type Config } from "./config.ts";
import { openDb } from "./db.ts";
import { buildApp } from "./http.ts";
import { flushAll } from "./deliver.ts";
import { pruneOld } from "./retention.ts";
import { homeFrom, writeRunFiles, clearRunFiles } from "./serverLifecycle.ts";
import { mkdirSync } from "node:fs";

export async function boot(cfg: Config) {
  const home = homeFrom(process.env);
  mkdirSync(home.dir, { recursive: true });
  const db = openDb(cfg.dbPath);
  const serverUrl = `http://${cfg.bind}:${cfg.port}`;

  const app = buildApp({ db, cfg: { inboxPeek: cfg.inboxPeek }, now: () => Date.now() });

  let server;
  try {
    server = Bun.serve({ hostname: cfg.bind, port: cfg.port, fetch: app, idleTimeout: 0 });
  } catch {
    // single-flight loser: another daemon already bound the port. Exit cleanly; the winner serves.
    console.error(`squad daemon: ${serverUrl} already in use — another daemon is running. exiting.`);
    db.close();
    process.exit(0);
  }
  writeRunFiles(home, cfg.port, process.pid);
  console.log(`squad-server on ${serverUrl} (home ${home.dir})`);

  // pty delivery retry loop: re-inject pending messages to panes that were busy/just-went-idle.
  const flush = setInterval(() => { try { flushAll(db); } catch { /* best-effort */ } }, cfg.flushMs);
  flush.unref?.();
  if (cfg.retentionDays > 0) setInterval(() => pruneOld(db, cfg, Date.now()), 3600_000);

  const shutdown = async () => {
    clearInterval(flush);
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
