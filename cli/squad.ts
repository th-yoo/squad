#!/usr/bin/env bun
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { mkdirSync, writeFileSync, readFileSync, rmSync, renameSync, symlinkSync, existsSync } from "node:fs";

type FetchLike = (req: Request) => Promise<Response>;
export interface AttachReq { as: string; group: string; cwd: string; serverUrl: string; brief: string; }
export interface UpReq extends AttachReq { master: boolean; headless: boolean; fresh: boolean; }
type UpLike = (r: UpReq) => void | Promise<void>;
export interface DownReq { as: string; rm: boolean; }
type DownLike = (r: DownReq) => void | Promise<void>;
interface CliEnv { SQUAD_SERVER_URL?: string; SQUAD_AGENT_ID?: string; }
export interface CliResult { code: number; out: string }

function parseFlags(argv: string[]): { positional: string[]; flags: Record<string, string>; bools: Set<string> } {
  const positional: string[] = []; const flags: Record<string, string> = {}; const bools = new Set<string>();
  const BOOL = new Set(["master", "autospawn", "live", "headless", "fresh", "rm"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) { const k = a.slice(2); if (BOOL.has(k)) bools.add(k); else flags[k] = argv[++i] ?? ""; }
    else positional.push(a);
  }
  return { positional, flags, bools };
}

// Brief for a headless one-shot worker (`up --headless`): drives the CLI flow with `-p`.
const briefText = (as: string, group: string) =>
  `You are Squad agent "${as}" in group "${group}".\n` +
  `1. Run: squad member add ${as} ${group}\n` +
  `2. Run: squad msg inbox   (see unread)\n` +
  `3. For each group with unread: squad msg read ${group}   (reads AND advances your cursor)\n` +
  `4. Do the work, then: squad msg send ${group} "..."   (reply / report)\n` +
  `Always read any group you act on. If you command your own sub-group, refine the order and ` +
  `squad msg send it into that sub-group.`;

// Brief for a LIVE slave (tmux `up`): connects over SSE-MCP and loops next_message.
const briefLive = (as: string, group: string) =>
  `You are Squad live agent "${as}" in group "${group}". Use your squad MCP tools (not the CLI).\n` +
  `1. Call the join tool with group "${group}".\n` +
  `2. Call next_message — it blocks until an order arrives, then returns it.\n` +
  `3. Do exactly what the order says, then call send with group "${group}" and text = your result.\n` +
  `4. Call next_message again to await the next order. Loop. If you command a sub-group, refine the ` +
  `order and send it into that sub-group, then report up.`;

// Brief for a LIVE MASTER (tmux `up --master`): already owns the room (seated by the CLI), so it
// just dispatches orders and loops next_message to collect replies. Operator-driven from its window.
const briefMaster = (as: string, group: string) =>
  `You are the MASTER of Squad room "${group}" (your id "${as}"); the room's other members are your slaves. Use your squad MCP tools (not the CLI).\n` +
  `1. Wait for a goal from your operator (typed in this window).\n` +
  `2. Turn it into concrete orders and, for each, call send with group "${group}" and text = the order.\n` +
  `3. Call next_message to receive a slave reply (it blocks until one arrives). Repeat until you have the replies you need; ignore echoes of orders you sent.\n` +
  `4. Aggregate the results, report them back here to your operator, then await the next goal. Loop.`;

// Lean CLAUDE_CONFIG_DIR for squad agents: shares the user's OAuth but loads NO plugins/
// hooks, so always-on agents never inherit a heavy per-turn hook (e.g. a memory plugin's
// Stop summarize) that slows every turn. Plugin-agnostic (enabledPlugins:{}).
export function agentClaudeJson(userClaudeJson: any, cwd: string) {
  return {
    oauthAccount: userClaudeJson.oauthAccount,        // required for OAuth recognition
    hasCompletedOnboarding: true,
    theme: userClaudeJson.theme ?? "dark",
    projects: { [cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
  };                                                  // enabledPlugins deliberately NOT carried over
}

// Build/refresh ~/.squad/agent-config/<id>; return its path, or null if prerequisites are
// missing (→ caller falls back to the current full-config launch rather than break auth).
export function ensureAgentConfig(home: { dir: string }, id: string, cwd: string,
                                  userHome = homedir()): string | null {
  try {
    const cred = `${userHome}/.claude/.credentials.json`;
    const userJsonPath = `${userHome}/.claude.json`;
    if (!existsSync(cred) || !existsSync(userJsonPath)) return null;       // no OAuth to share → bail
    const userJson = JSON.parse(readFileSync(userJsonPath, "utf8"));
    if (!userJson.oauthAccount) return null;
    const dir = `${home.dir}/agent-config/${id}`;
    mkdirSync(`${dir}/plugins`, { recursive: true });                     // empty → no plugins
    const link = `${dir}/.credentials.json`, tmp = `${link}.tmp`;         // atomic re-link: tolerates token
    try { rmSync(tmp); } catch {}                                         // refresh AND concurrent same-id races
    symlinkSync(cred, tmp); renameSync(tmp, link);                        // (rename is atomic; no missing-link window)
    writeFileSync(`${dir}/.claude.json`, JSON.stringify(agentClaudeJson(userJson, cwd), null, 2));
    writeFileSync(`${dir}/settings.json`, JSON.stringify({ enabledPlugins: {} }, null, 2));
    return dir;
  } catch { return null; }                                                // best-effort; never block a launch
}

// Stable per-agent claude session id, stored OUTSIDE the config dir (the file is the source of
// truth — the tmux path can't capture claude's stdout). First call (or --fresh) starts a new
// session; later calls resume it. Headless one-shots pass fresh=true.
export function ensureSession(home: { dir: string }, id: string, fresh = false): { flag: string; sid: string } {
  const path = `${home.dir}/sessions/${id}`;
  if (!fresh && existsSync(path)) {
    const sid = readFileSync(path, "utf8").trim();
    // Resume by the FULL stored UUID (globally unique → claude resolves it directly, no picker).
    // A blank/corrupt file would make `--resume` argless → claude shows its session menu and the
    // headless/tmux launch hangs; guard by falling through to a fresh `--session-id` instead.
    if (sid) return { flag: `--resume ${sid}`, sid };
  }
  mkdirSync(`${home.dir}/sessions`, { recursive: true });
  const sid = randomUUID();
  writeFileSync(path, sid);
  return { flag: `--session-id ${sid}`, sid };
}

// All shell expansions double-quoted (cwd/paths may contain spaces). sessionFlag = "--session-id <id>" | "--resume <id>" | "".
// `-n <id>` sets the session DISPLAY name (prompt box, /resume picker, terminal title) — human-recognizable;
// resume stays keyed on the unique uuid in sessionFlag (a name alone always opens claude's picker).
export function attachScript(r: AttachReq, mcpCfg: string, configDir: string | null, sessionFlag = ""): string {
  const tools = "Bash(squad:*),mcp__squad__join,mcp__squad__next_message,mcp__squad__send,mcp__squad__inbox,mcp__squad__groups";
  const lean = configDir ? `export CLAUDE_CONFIG_DIR="${configDir}"\n` : "";  // lean: no plugins/hooks
  const sf = sessionFlag ? sessionFlag + " " : "";
  return `#!/bin/sh\ncd "${r.cwd}"\n${lean}` +
    `export SQUAD_SERVER_URL="${r.serverUrl}"\nexport SQUAD_AGENT_ID="${r.as}"\n` +
    `exec claude -n "${r.as}" ${sf}--strict-mcp-config --mcp-config "${mcpCfg}" --allowedTools "${tools}"\n`;
}

// Account-wide squad MCP entry for ~/.claude.json. The header is the LITERAL `${SQUAD_AGENT_ID}` —
// claude expands it per session from the env (so each session is its own agent; an unset var → empty
// header → the daemon serves it as an anonymous, inert connection). Same SSE shape squad already uses.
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
  upImpl: UpLike = () => { throw new Error("no launcher"); },
  downImpl: DownLike = () => { throw new Error("no down driver"); },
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
  const cwd = flags.repo ?? process.cwd();   // --repo defaults to $PWD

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

  if (noun === "up") {
    const id = positional[1], room = positional[2];
    if (!id || !room) return { code: 1, out: "usage: squad up <id> <room> [--master] [--repo <dir>] [--headless] [--fresh]" };
    const master = bools.has("master"), headless = bools.has("headless");
    const e = await seat(id, room, master, false);   // launched explicitly → autoSpawn:false
    if (e) return e;
    const brief = headless ? briefText(id, room) : (master ? briefMaster(id, room) : briefLive(id, room));
    await upImpl({ as: id, group: room, cwd, serverUrl: base, brief, master, headless, fresh: bools.has("fresh") });
    return { code: 0, out: `up ${id} → ${room}${master ? " (master)" : ""}${headless ? " (headless)" : ` in tmux window "${id}" (watch: tmux attach -t squad)`}` };
  }

  if (noun === "down") {
    const id = positional[1];
    if (!id) return { code: 1, out: "usage: squad down <id> [<room>] [--rm]" };
    const room = positional[2]; const rm = bools.has("rm");
    if (rm && room) await call("DELETE", `/groups/${room}/members/${id}`);   // best-effort membership removal
    await downImpl({ as: id, rm });
    return { code: 0, out: `down ${id}${rm ? " (removed)" : ""}` };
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
    // Unified launcher: lean claude as <id>. Default = watchable tmux window (resumable via ensureSession);
    // --headless = one-shot `-p` worker (fresh session). Same lean CLAUDE_CONFIG_DIR for both.
    const up = async (r: UpReq) => {
      const cfg = ensureAgentConfig(home, r.as, r.cwd);
      if (r.headless) {
        const { flag } = ensureSession(home, r.as, true);   // one-shot → always fresh
        Bun.spawn(["claude", "-n", r.as, ...flag.split(" "), "--output-format", "json", "--allowedTools", "Bash(squad:*)", "-p", r.brief],
          { cwd: r.cwd, env: { ...process.env, ...(cfg ? { CLAUDE_CONFIG_DIR: cfg } : {}), SQUAD_SERVER_URL: r.serverUrl, SQUAD_AGENT_ID: r.as }, stdout: "ignore", stderr: "ignore" }).unref();
        return;
      }
      const { flag } = ensureSession(home, r.as, r.fresh);
      mkdirSync(`${home.dir}/attach`, { recursive: true });
      const mcpCfg = `${home.dir}/attach/${r.as}.mcp.json`;
      writeFileSync(mcpCfg, JSON.stringify({ mcpServers: { squad: { type: "sse", url: `${r.serverUrl}/mcp/sse`, headers: { "X-Squad-Agent": r.as } } } }));
      const script = `${home.dir}/attach/${r.as}.sh`;
      writeFileSync(script, attachScript(r, mcpCfg, cfg, flag));
      const T = (a: string[]) => Bun.spawnSync(["tmux", ...a]);
      const has = T(["has-session", "-t", "squad"]).exitCode === 0;
      const mk = has ? ["new-window", "-t", "squad", "-n", r.as] : ["new-session", "-d", "-s", "squad", "-n", r.as];
      const pane = T([...mk, "-P", "-F", "#{pane_id}", `sh ${script}`]).stdout.toString().trim();
      const cap = () => T(["capture-pane", "-pt", pane]).stdout.toString();
      const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
      for (let i = 0; i < 60; i++) {                          // accept trust prompt, then wait for the input box
        const s = cap();
        if (/trust this folder/i.test(s)) T(["send-keys", "-t", pane, "Enter"]);
        if (/auto mode on|for shortcuts/.test(s)) break;
        await sleep(500);
      }
      T(["send-keys", "-t", pane, "-l", r.brief]);            // inject the role brief
      await sleep(400);
      T(["send-keys", "-t", pane, "Enter"]);
    };
    // Stop an agent's tmux window; --rm also purges its lean config + saved session.
    const down = (r: DownReq) => {
      Bun.spawnSync(["tmux", "kill-window", "-t", `squad:${r.as}`]);
      if (r.rm) {
        try { rmSync(`${home.dir}/agent-config/${r.as}`, { recursive: true, force: true }); } catch {}
        try { rmSync(`${home.dir}/sessions/${r.as}`, { force: true }); } catch {}
      }
    };
    const res = await main(argv, { ...process.env, SQUAD_SERVER_URL: baseUrl }, (req) => fetch(req), up, down);
    process.stdout.write(res.out + "\n");
    process.exit(res.code);
  }
}
