#!/usr/bin/env bun
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { writeFileSync, readFileSync, existsSync } from "node:fs";

type FetchLike = (req: Request) => Promise<Response>;
interface CliEnv { SQUAD_SERVER_URL?: string; SQUAD_AGENT_ID?: string; }
export interface CliResult { code: number; out: string }

function parseFlags(argv: string[]): { positional: string[]; flags: Record<string, string>; bools: Set<string> } {
  const positional: string[] = []; const flags: Record<string, string> = {}; const bools = new Set<string>();
  const BOOL = new Set(["master", "live"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) { const k = a.slice(2); if (BOOL.has(k)) bools.add(k); else flags[k] = argv[++i] ?? ""; }
    else positional.push(a);
  }
  return { positional, flags, bools };
}

// Account-wide squad MCP entry for ~/.claude.json. The header is the LITERAL `${SQUAD_AGENT_ID}` —
// claude expands it per session from the env (so each session is its own agent; an unset var → empty
// header → the daemon serves it as an anonymous, inert connection). Same SSE shape squad uses.
export function accountMcpEntry(serverUrl: string) {
  return { type: "sse", url: `${serverUrl}/mcp/sse`, headers: { "X-Squad-Agent": "${SQUAD_AGENT_ID}" } };
}
// Idempotent read-modify-write of ~/.claude.json's mcpServers.squad. Returns the path written.
export function installAccountMcp(serverUrl: string, userHome = homedir()): string {
  const path = `${userHome}/.claude.json`;
  const j = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  j.mcpServers = j.mcpServers ?? {};
  j.mcpServers.squad = accountMcpEntry(serverUrl);
  writeFileSync(path, JSON.stringify(j, null, 2));
  return path;
}
export function uninstallAccountMcp(userHome = homedir()): string {
  const path = `${userHome}/.claude.json`;
  if (existsSync(path)) {
    const j = JSON.parse(readFileSync(path, "utf8"));
    if (j.mcpServers) { delete j.mcpServers.squad; writeFileSync(path, JSON.stringify(j, null, 2)); }
  }
  return path;
}

export async function main(
  argv: string[], env: CliEnv,
  fetchImpl: FetchLike = (r) => fetch(r),
): Promise<CliResult> {
  const base = env.SQUAD_SERVER_URL ?? "http://127.0.0.1:4319";
  const me = env.SQUAD_AGENT_ID ?? "";
  const { positional, flags, bools } = parseFlags(argv);
  const as = flags.as ?? me;
  const call = (method: string, path: string, body?: unknown): Promise<Response> =>
    fetchImpl(new Request(base + path, {
      method, headers: { ...(as ? { "X-Squad-Agent": as } : {}), "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
  // call under an explicit identity (seat the *target* id, not the caller).
  const callAs = (ident: string, method: string, path: string, body?: unknown): Promise<Response> =>
    fetchImpl(new Request(base + path, {
      method, headers: { "X-Squad-Agent": ident, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
  const dump = async (r: Response): Promise<CliResult> => ({ code: r.ok ? 0 : 1, out: (await r.text()).trim() });

  const noun = positional[0]; const verb = positional[1];
  const cwd = flags.repo ?? process.cwd();   // --repo defaults to $PWD (the member's working dir)

  // Seat <id> as a member (master:true → owner) of <room>, create-or-join. Returns an error result or null.
  const seat = async (id: string, room: string, master: boolean, autoSpawn: boolean): Promise<CliResult | null> => {
    const reg = await callAs(id, "POST", "/agents", { id, name: id, spawn: { mode: "resumable", cwd }, autoSpawn });
    if (!reg.ok) return dump(reg);
    const g = await callAs(id, "POST", "/groups", { name: room, master });
    return g.ok ? null : dump(g);
  };

  if (noun === "room") {
    const room = positional[2];
    if (verb === "create") {
      if (!room) return { code: 1, out: "usage: squad room create <room> [--as <master-id>]" };
      if (!as) return { code: 1, out: "room create: set --as <id> or SQUAD_AGENT_ID (the master)" };
      const e = await seat(as, room, true, false);
      return e ?? { code: 0, out: `room ${room} (master ${as})` };
    }
    if (verb === "ls") return dump(await call("GET", "/groups"));
    if (verb === "get") { if (!room) return { code: 1, out: "usage: squad room get <room>" }; return dump(await call("GET", `/groups/${room}`)); }
    if (verb === "set") { const nm = positional[3]; if (!room || !nm) return { code: 1, out: "usage: squad room set <room> <new-master-id>" }; return dump(await call("POST", `/groups/${room}/master`, { master: nm })); }
    if (verb === "rm") { if (!room) return { code: 1, out: "usage: squad room rm <room>" }; return dump(await call("DELETE", `/groups/${room}`)); }
    return { code: 1, out: `unknown: squad room ${verb ?? ""}` };
  }

  if (noun === "member") {
    if (verb === "add") {
      const id = positional[2], room = positional[3];
      if (!id || !room) return { code: 1, out: "usage: squad member add <id> <room> [--master] [--live]" };
      const e = await seat(id, room, bools.has("master"), !(bools.has("master") || bools.has("live")));
      return e ?? { code: 0, out: `${id} added to ${room}${bools.has("master") ? " (master)" : ""}` };
    }
    if (verb === "ls") { const room = positional[2]; if (!room) return { code: 1, out: "usage: squad member ls <room>" }; return dump(await call("GET", `/groups/${room}/members`)); }
    if (verb === "rename") { const id = positional[2], to = positional[3]; if (!id || !to) return { code: 1, out: "usage: squad member rename <id> <new>" }; return dump(await callAs(id, "POST", "/rename", { to })); }
    if (verb === "rm") { const id = positional[2], room = positional[3]; if (!id || !room) return { code: 1, out: "usage: squad member rm <id> <room>" }; return dump(await call("DELETE", `/groups/${room}/members/${id}`)); }
    return { code: 1, out: `unknown: squad member ${verb ?? ""}` };
  }

  if (noun === "msg") {
    const room = positional[2];
    if (verb === "send") {
      if (!room) return { code: 1, out: "usage: squad msg send <room> <text...>" };
      return dump(await call("POST", `/groups/${room}/messages`, { id: flags.id ?? randomUUID(), text: positional.slice(3).join(" "), inReplyTo: flags.reply ?? null }));
    }
    if (verb === "read") {
      if (!room) return { code: 1, out: "usage: squad msg read <room>" };
      const inbox = await (await call("GET", "/inbox")).json() as any[];
      const e = inbox.find((x) => x.group === room);
      if (!e) {
        const probe = await call("GET", `/groups/${room}/messages?since=0`);
        if (!probe.ok) return { code: 1, out: (await probe.text()).trim() };
        return { code: 0, out: "[]" };
      }
      const all = await (await call("GET", `/groups/${room}/messages?since=${e.cursor}`)).text();
      await call("POST", "/cursors", { group: room, lastSeq: e.latestSeq });
      return { code: 0, out: all.trim() };
    }
    if (verb === "inbox") return dump(await call("GET", "/inbox"));
    return { code: 1, out: `unknown: squad msg ${verb ?? ""}` };
  }

  if (noun === "mcp") {
    // Account-wide squad MCP in ~/.claude.json so every claude session has the squad tools; identity
    // is each session's $SQUAD_AGENT_ID (set by the `sq` shell function). One-time setup.
    if (verb === "install") return { code: 0, out: `installed account-wide squad MCP → ${installAccountMcp(base)} (sessions identify via $SQUAD_AGENT_ID)` };
    if (verb === "uninstall") return { code: 0, out: `removed squad from ${uninstallAccountMcp()}` };
    return { code: 1, out: "usage: squad mcp <install|uninstall>" };
  }

  if (noun === "shell-init") {
    // Print the `sq` function: `sq <name>` opens a named squad session (name → $SQUAD_AGENT_ID + -n).
    return { code: 0, out:
      `# squad: add to ~/.bashrc — then \`sq <name>\` opens a named squad session\n` +
      `#   sq p1-ct            # fresh session named p1-ct, squad id = p1-ct\n` +
      `#   sq p1-ct -r p1-ct   # + pick a prior context from claude's picker\n` +
      `sq() { SQUAD_AGENT_ID="$1" claude -n "$1" "\${@:2}"; }` };
  }

  if (noun === "status") return dump(await call("GET", "/health"));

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
    if (argv[0] === "claude") {
      // `squad claude <name> [claude-args...]` — open an interactive claude AS squad member <name>:
      // sets SQUAD_AGENT_ID + the -n display name, then hands the terminal to claude. With the
      // account-wide squad MCP (`squad mcp install`), the session identifies as <name>. No shell fn needed.
      const name = argv[1];
      if (!name) { process.stderr.write("usage: squad claude <name> [claude-args...]\n"); process.exit(1); }
      const proc = Bun.spawn(["claude", "-n", name, ...argv.slice(2)], {
        stdin: "inherit", stdout: "inherit", stderr: "inherit",
        env: { ...process.env, SQUAD_AGENT_ID: name },
      });
      process.exit(await proc.exited);
    }
    const res = await main(argv, { ...process.env, SQUAD_SERVER_URL: baseUrl }, (req) => fetch(req));
    process.stdout.write(res.out + "\n");
    process.exit(res.code);
  }
}
