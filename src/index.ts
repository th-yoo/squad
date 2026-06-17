import { loadConfig, type Config } from "./config.ts";
import { openDb } from "./db.ts";
import { Orchestrator } from "./orchestrator.ts";
import { Sse } from "./sse.ts";
import { buildApp } from "./http.ts";
import { mcpMount } from "./mcp.ts";
import { realSpawnWorker } from "./spawnWorker.ts";
import { pruneOld } from "./retention.ts";
import { homeFrom, writeRunFiles, clearRunFiles } from "./serverLifecycle.ts";
import { mkdirSync } from "node:fs";

export function probeClaude(helpOutput: string): boolean {
  return helpOutput.includes("--session-id") && helpOutput.includes("--resume");
}
async function getClaudeHelp(bin: string): Promise<string> {
  try {
    const p = Bun.spawn([bin, "--help"], { stdout: "pipe", stderr: "pipe" });
    await p.exited;
    return (await new Response(p.stdout).text()) + (await new Response(p.stderr).text());
  } catch { return ""; }
}

export async function boot(cfg: Config) {
  const home = homeFrom(process.env);
  mkdirSync(home.dir, { recursive: true });
  const db = openDb(cfg.dbPath);
  const serverUrl = `http://${cfg.bind}:${cfg.port}`;
  const claudeOk = probeClaude(await getClaudeHelp(cfg.claudeBin));
  if (!claudeOk) console.error(`WARNING: '${cfg.claudeBin}' lacks --session-id/--resume; spawning will fail.`);

  const sse = new Sse();
  const orchestrator = new Orchestrator(db, { ...cfg, serverUrl }, realSpawnWorker);
  const app = buildApp({ db, cfg: { ...cfg }, orchestrator, sse, healthProbe: () => claudeOk });
  // Live members (Pattern 1) connect here as MCP clients; REST + Bash(squad:*) stay as-is.
  const handleMcp = mcpMount({ db, cfg: { ...cfg }, sse, orch: orchestrator, now: () => Date.now() });
  const fetch = (req: Request): Promise<Response> =>
    new URL(req.url).pathname.startsWith("/mcp") ? handleMcp(req) : app(req);

  orchestrator.reconcile((pid) => { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } });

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
    await Promise.race([orchestrator.idle(), new Promise((r) => setTimeout(r, cfg.drainGraceMs))]);
    for (const r of db.query<{ pid: number | null }, []>("SELECT pid FROM spawn_runs WHERE status='running'").all()) {
      if (r.pid != null) { try { process.kill(r.pid, "SIGKILL"); } catch { /* gone */ } }
    }
    db.close();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  return { server, db, orchestrator };
}

if (import.meta.main) { await boot(loadConfig()); }
