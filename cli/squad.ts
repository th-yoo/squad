#!/usr/bin/env bun
import { randomUUID } from "node:crypto";

type FetchLike = (req: Request) => Promise<Response>;
export interface SpawnReq { repo: string; group: string; as: string; }
type SpawnLike = (r: SpawnReq) => void;
interface CliEnv { SQUAD_SERVER_URL?: string; SQUAD_AGENT_ID?: string; }
export interface CliResult { code: number; out: string }

function parseFlags(argv: string[]): { positional: string[]; flags: Record<string, string>; bools: Set<string> } {
  const positional: string[] = []; const flags: Record<string, string> = {}; const bools = new Set<string>();
  const BOOL = new Set(["master", "autospawn", "live"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) { const k = a.slice(2); if (BOOL.has(k)) bools.add(k); else flags[k] = argv[++i] ?? ""; }
    else positional.push(a);
  }
  return { positional, flags, bools };
}

const briefText = (as: string, group: string) =>
  `You are Squad agent "${as}" in group "${group}".\n` +
  `1. Run: squad register --as ${as} --group ${group}\n` +
  `2. Run: squad inbox   (see unread)\n` +
  `3. For each group with unread: squad read --group ${group}   (reads AND advances your cursor)\n` +
  `4. Do the work, then: squad send --group ${group} --text "..."   (reply / report)\n` +
  `Always call squad read for any group you act on. If you command your own sub-group, ` +
  `refine the order and squad send it into that sub-group.`;

export async function main(
  argv: string[], env: CliEnv,
  fetchImpl: FetchLike = (r) => fetch(r),
  spawnImpl: SpawnLike = () => { throw new Error("no launcher"); },
): Promise<CliResult> {
  const base = env.SQUAD_SERVER_URL ?? "http://127.0.0.1:4319";
  const me = env.SQUAD_AGENT_ID ?? "";
  const { flags, bools } = parseFlags(argv);
  const as = flags.as ?? me;
  const call = (method: string, path: string, body?: unknown): Promise<Response> =>
    fetchImpl(new Request(base + path, {
      method, headers: { ...(as ? { "X-Squad-Agent": as } : {}), "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
  const dump = async (r: Response): Promise<CliResult> => ({ code: r.ok ? 0 : 1, out: (await r.text()).trim() });

  const cmd = argv[0];

  if (cmd === "register") {
    // --live: a Pattern-1 live member that connects over MCP. autoSpawn=false so the daemon
    // never spawns a headless duplicate for it (offline → escalate via spawn_headless instead).
    const card = { id: as, name: as, spawn: { mode: "resumable", cwd: flags.cwd ?? process.cwd() }, autoSpawn: bools.has("master") || bools.has("live") ? false : true };
    const a = await call("POST", "/agents", card);
    if (!a.ok) return dump(a);
    if (flags.group) await call("POST", "/groups", { name: flags.group, master: bools.has("master") });
    return { code: 0, out: `registered ${as}${flags.group ? ` in ${flags.group}` : ""}` };
  }
  if (cmd === "groups") return dump(await call("GET", "/groups"));
  if (cmd === "status") return dump(await call("GET", "/health"));
  if (cmd === "send") return dump(await call("POST", `/groups/${flags.group}/messages`, { id: flags.id ?? randomUUID(), text: flags.text, inReplyTo: flags.reply ?? null }));
  if (cmd === "inbox") return dump(await call("GET", "/inbox"));
  if (cmd === "read") {
    const inbox = await (await call("GET", "/inbox")).json() as any[];
    const e = inbox.find((x) => x.group === flags.group);
    if (!e) {
      const probe = await call("GET", `/groups/${flags.group}/messages?since=0`);
      if (!probe.ok) return { code: 1, out: (await probe.text()).trim() };
      return { code: 0, out: "[]" };
    }
    const all = await (await call("GET", `/groups/${flags.group}/messages?since=${e.cursor}`)).text();
    await call("POST", "/cursors", { group: flags.group, lastSeq: e.latestSeq });
    return { code: 0, out: all.trim() };
  }
  if (cmd === "spawn") {
    // Do NOT pre-join the group here — that would seat the launcher's identity into it.
    // The launched agent self-registers + joins on startup (via its brief / wake prompt).
    spawnImpl({ repo: flags.repo!, group: flags.group!, as: flags.as! });
    return { code: 0, out: `spawning ${flags.as} in ${flags.repo} → group ${flags.group}` };
  }
  if (cmd === "brief") return { code: 0, out: briefText(flags.as ?? as, flags.group!) };
  // rename the caller's id everywhere (id is set by --as / SQUAD_AGENT_ID, like /rename names a session)
  if (cmd === "rename") return dump(await call("POST", "/rename", { to: flags.to }));

  return { code: 1, out: `unknown command: ${argv.join(" ")}` };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv[0] === "serve") {
    const { boot } = await import("../src/index.ts");
    const { loadConfig } = await import("../src/config.ts");
    await boot(loadConfig());
  } else {
    const { homeFrom, ensureServer } = await import("../src/serverLifecycle.ts");
    const home = homeFrom(process.env);
    const baseUrl = await ensureServer(home, {
      probe: async (port) => { try { return (await fetch(`http://127.0.0.1:${port}/health`)).ok; } catch { return false; } },
      start: () => {
        // Compiled standalone binary (`bun build --compile`) → re-exec self (no `bun` needed);
        // dev (`bun cli/squad.ts`) → spawn `bun <script> serve`.
        const compiled = import.meta.path.startsWith("/$bunfs");
        const cmd = compiled ? [process.execPath, "serve"] : ["bun", import.meta.path, "serve"];
        Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore", stdin: "ignore" }).unref();
      },
      waitMs: 5000, sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    });
    const launcher = (r: SpawnReq) => {
      const prompt = briefText(r.as, r.group);
      Bun.spawn(["claude", "--output-format", "json", "--session-id", randomUUID(), "--allowedTools", "Bash(squad:*)", "-p", prompt],
        { cwd: r.repo, env: { ...process.env, SQUAD_SERVER_URL: baseUrl, SQUAD_AGENT_ID: r.as }, stdout: "ignore", stderr: "ignore" }).unref();
    };
    const res = await main(argv, { ...process.env, SQUAD_SERVER_URL: baseUrl }, (req) => fetch(req), launcher);
    process.stdout.write(res.out + "\n");
    process.exit(res.code);
  }
}
