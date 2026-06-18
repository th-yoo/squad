#!/usr/bin/env bun
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { mkdirSync, writeFileSync, readFileSync, rmSync, renameSync, symlinkSync, existsSync } from "node:fs";

type FetchLike = (req: Request) => Promise<Response>;
export interface SpawnReq { repo: string; group: string; as: string; }
type SpawnLike = (r: SpawnReq) => void;
export interface AttachReq { as: string; group: string; cwd: string; serverUrl: string; brief: string; }
type AttachLike = (r: AttachReq) => void | Promise<void>;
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

// Brief for a LIVE member (attach): connects over SSE-MCP and loops next_message — not the headless CLI flow.
const briefLive = (as: string, group: string) =>
  `You are Squad live agent "${as}" in group "${group}". Use your squad MCP tools (not the CLI).\n` +
  `1. Call the join tool with group "${group}".\n` +
  `2. Call next_message — it blocks until an order arrives, then returns it.\n` +
  `3. Do exactly what the order says, then call send with group "${group}" and text = your result.\n` +
  `4. Call next_message again to await the next order. Loop. If you command a sub-group, refine the ` +
  `order and send it into that sub-group, then report up.`;

// Brief for a LIVE MASTER (attach --master): already owns the room (registered master-side by the
// CLI), so it just dispatches orders to its slaves and loops next_message to collect their replies.
// Operator-driven — you watch and steer it in its tmux window.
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

// All shell expansions double-quoted (cwd/paths may contain spaces).
export function attachScript(r: AttachReq, mcpCfg: string, configDir: string | null): string {
  const tools = "Bash(squad:*),mcp__squad__join,mcp__squad__next_message,mcp__squad__send,mcp__squad__inbox,mcp__squad__groups";
  const lean = configDir ? `export CLAUDE_CONFIG_DIR="${configDir}"\n` : "";  // lean: no plugins/hooks
  return `#!/bin/sh\ncd "${r.cwd}"\n${lean}` +
    `export SQUAD_SERVER_URL="${r.serverUrl}"\nexport SQUAD_AGENT_ID="${r.as}"\n` +
    `exec claude --strict-mcp-config --mcp-config "${mcpCfg}" --allowedTools "${tools}"\n`;
}

export async function main(
  argv: string[], env: CliEnv,
  fetchImpl: FetchLike = (r) => fetch(r),
  spawnImpl: SpawnLike = () => { throw new Error("no launcher"); },
  attachImpl: AttachLike = () => { throw new Error("no attach driver"); },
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
  // call under an explicit identity (attach --master must register the *target* id, not the caller).
  const callAs = (ident: string, method: string, path: string, body?: unknown): Promise<Response> =>
    fetchImpl(new Request(base + path, {
      method, headers: { "X-Squad-Agent": ident, "content-type": "application/json" },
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
  if (cmd === "attach") {
    // Launch a *watchable* live member: claude in a tmux window, bound to the SSE MCP as <id>,
    // auto-driven to loop next_message. Same SSE duplex; tmux is just the visible skin.
    // --master: seat <id> as the room's master and inject the master brief instead of the slave brief.
    const id = positional[1]; const room = positional[2];
    if (!id || !room) return { code: 1, out: "usage: squad attach <id> <room> [--master] [--cwd <dir>]" };
    const isMaster = bools.has("master");
    const cwd = flags.cwd ?? process.cwd();
    if (isMaster) {
      // Own the room before the agent connects (setMaster is order-independent → also claims a room a
      // slave already created). The master agent then just dispatches + loops next_message.
      const reg = await callAs(id, "POST", "/agents", { id, name: id, spawn: { mode: "resumable", cwd }, autoSpawn: false });
      if (!reg.ok) return dump(reg);
      await callAs(id, "POST", "/groups", { name: room, master: true });
    }
    await attachImpl({ as: id, group: room, cwd, serverUrl: base, brief: isMaster ? briefMaster(id, room) : briefLive(id, room) });
    return { code: 0, out: `attaching ${id} → room ${room}${isMaster ? " (master)" : ""} in tmux window "${id}" (watch: tmux attach -t squad)` };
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
      const cfg = ensureAgentConfig(home, r.as, r.repo);
      Bun.spawn(["claude", "--output-format", "json", "--session-id", randomUUID(), "--allowedTools", "Bash(squad:*)", "-p", prompt],
        { cwd: r.repo, env: { ...process.env, ...(cfg ? { CLAUDE_CONFIG_DIR: cfg } : {}), SQUAD_SERVER_URL: baseUrl, SQUAD_AGENT_ID: r.as }, stdout: "ignore", stderr: "ignore" }).unref();
    };
    // Watchable live member: claude in a tmux window on the SSE MCP, auto-driven to join + loop next_message.
    const attach = async (r: AttachReq) => {
      mkdirSync(`${home.dir}/attach`, { recursive: true });
      const cfg = ensureAgentConfig(home, r.as, r.cwd);
      const mcpCfg = `${home.dir}/attach/${r.as}.mcp.json`;
      writeFileSync(mcpCfg, JSON.stringify({ mcpServers: { squad: { type: "sse", url: `${r.serverUrl}/mcp/sse`, headers: { "X-Squad-Agent": r.as } } } }));
      const script = `${home.dir}/attach/${r.as}.sh`;
      writeFileSync(script, attachScript(r, mcpCfg, cfg));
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
      T(["send-keys", "-t", pane, "-l", r.brief]);            // inject the live-member brief
      await sleep(400);
      T(["send-keys", "-t", pane, "Enter"]);
    };
    const res = await main(argv, { ...process.env, SQUAD_SERVER_URL: baseUrl }, (req) => fetch(req), launcher, attach);
    process.stdout.write(res.out + "\n");
    process.exit(res.code);
  }
}
