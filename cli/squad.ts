#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join as pathJoin } from "node:path";

type FetchLike = (req: Request) => Promise<Response>;
interface CliEnv { SQUAD_SERVER_URL?: string; SQUAD_AGENT_ID?: string; TMUX_PANE?: string; TMUX?: string; GOOSE_BIN?: string; }
// `exec`, when set, tells the wrapper to hand the pane to this argv (used by `squad goose` → goose session).
export interface CliResult { code: number; out: string; exec?: string[] }

// Onboarding context block this verb writes for a goose member (compact runtime variant;
// docs/squad.goosehints is the separate, fuller manual guide — they intentionally differ).
// Idempotent + never clobbers: writes a MARKED block, so a re-run (or an existing user
// .goosehints) is preserved.
function writeGoosehints(dir: string, name: string, room: string): void {
  const path = pathJoin(dir, ".goosehints");
  const marker = `# squad-member:${name}:${room}`;
  const block = [
    marker,
    "# Squad membership",
    `You are squad member "${name}" in room "${room}".`,
    `- Receive is PULL/manual (no real-time push yet): run  squad msg read ${room}  to get new messages.`,
    `- Post with:  squad msg send ${room} "<text>"   (identity auto-resolves; else --as ${name})`,
    "- No backticks or $(…) in <text> — your shell would run them; write plain prose.",
    "- You are already joined; do NOT run `squad join` again. Keep messages short.",
    `# end squad-member:${name}:${room}`,
    "",
  ].join("\n");
  if (!existsSync(path)) { writeFileSync(path, block); return; }
  const cur = readFileSync(path, "utf8");
  if (cur.includes(marker)) return;                 // already onboarded for this name/room — no-op
  writeFileSync(path, cur.replace(/\s*$/, "") + "\n\n" + block); // append, keep the user's content
}

function parseFlags(argv: string[]): { positional: string[]; flags: Record<string, string> } {
  const positional: string[] = []; const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const next = argv[i + 1];
      // boolean flag (e.g. --goose) when nothing follows or the next token is another flag; no squad
      // value starts with "--", so this never swallows a real value (--to a,b / --as id keep working).
      if (next === undefined || next.startsWith("--")) flags[a.slice(2)] = "";
      else flags[a.slice(2)] = argv[++i]!;
    } else positional.push(a);
  }
  return { positional, flags };
}

export async function main(
  argv: string[], env: CliEnv,
  fetchImpl: FetchLike = (r) => fetch(r),
): Promise<CliResult> {
  const base = env.SQUAD_SERVER_URL ?? "http://127.0.0.1:4319";
  const { positional, flags } = parseFlags(argv);

  // Resolve the caller's id. Env doesn't persist across an agent's separate Bash calls, so the
  // primary path is pane→id via GET /whoami (registered at `squad join`). --as / SQUAD_AGENT_ID override.
  let _me: string | null | undefined;
  const me = async (): Promise<string | null> => {
    if (_me !== undefined) return _me;
    _me = flags.as ?? env.SQUAD_AGENT_ID ?? null;
    if (!_me && env.TMUX_PANE) {
      const r = await fetchImpl(new Request(`${base}/whoami?pane=${encodeURIComponent(env.TMUX_PANE)}`));
      if (r.ok) _me = (await r.json() as { id: string }).id;
    }
    return _me;
  };

  const get = (path: string): Promise<Response> => fetchImpl(new Request(base + path));
  // identity rides in the JSON-RPC params as `as` (no header).
  const rpc = (method: string, params: Record<string, unknown>, ident: string): Promise<Response> =>
    fetchImpl(new Request(`${base}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: 1, method, params: { ...params, as: ident } }),
    }));

  const dumpGet = async (r: Response): Promise<CliResult> => ({ code: r.ok ? 0 : 1, out: (await r.text()).trim() });
  const dumpRpc = async (r: Response): Promise<CliResult> => {
    const txt = (await r.text()).trim();
    let j: any; try { j = JSON.parse(txt); } catch { return { code: r.ok ? 0 : 1, out: txt }; }
    if (j?.error) { const e = j.error; return { code: 1, out: typeof e === "string" ? e : (e.message ?? JSON.stringify(e)) }; }
    return { code: 0, out: typeof j?.result === "string" ? j.result : JSON.stringify(j?.result ?? j) };
  };
  const noId = { code: 1, out: "no identity: run inside tmux after `squad join <name> <room>`, or pass --as <id>" };

  const noun = positional[0]; const verb = positional[1];

  // squad join <name> <room> — register this tmux pane as member <name> of <room>.
  if (noun === "join") {
    const name = positional[1], room = positional[2];
    if (!name || !room) return { code: 1, out: "usage: squad join <name> <room>" };
    const pane = env.TMUX_PANE;
    if (!pane) return { code: 1, out: "squad join must run inside tmux (no $TMUX_PANE); for send-only use --as <id>" };
    const socket = env.TMUX ? env.TMUX.split(",")[0]! : null;
    // --goose: this pane runs `goose session` (vs the default claude TUI). Picks the readiness gate.
    const kind = flags.goose !== undefined ? "goose" : "claude";
    return dumpRpc(await rpc("room.join", { room, pane, socket, kind }, name));
  }

  // squad goose <name> <room> [dir] [--serve <url>] — one-command goose member.
  //   default (pane): join kind=goose, drop a pull-only .goosehints, hand THIS pane to `goose session`.
  //                   Send is real-time; RECEIVE is pull-only (`squad msg read`) — no push to a goose pane.
  //   --serve <url>:  ACP member on a running `goose serve` — real-time push + wake. No pane, no exec; the
  //                   operator runs `goose serve --with-builtin developer` and the daemon handshakes/onboards.
  if (noun === "goose") {
    const name = positional[1], room = positional[2];
    const dir = positional[3] ?? process.cwd();
    if (!name || !room) return { code: 1, out: "usage: squad goose <name> <room> [dir] [--serve <url>]" };
    if (flags.serve !== undefined) {
      if (!flags.serve) return { code: 1, out: "usage: squad goose <name> <room> [dir] --serve <baseURL>" };
      // ACP: the daemon does the goose-serve handshake + onboarding; no pane, no `goose session` launch.
      return dumpRpc(await rpc("room.join", { room, kind: "goose-acp", endpoint: flags.serve, cwd: dir }, name));
    }
    const pane = env.TMUX_PANE;
    if (!pane) return { code: 1, out: "squad goose must run inside tmux (no $TMUX_PANE); or use --serve <url>" };
    const socket = env.TMUX ? env.TMUX.split(",")[0]! : null;
    // room.join is create-or-join, so this both makes the room (if new) and seats the goose member.
    const joined = await dumpRpc(await rpc("room.join", { room, pane, socket, kind: "goose" }, name));
    if (joined.code !== 0) return joined; // join failed → surface it; do NOT launch goose
    writeGoosehints(dir, name, room);
    return { code: 0, out: "", exec: [env.GOOSE_BIN ?? "goose", "session"] }; // GOOSE_BIN overrides PATH lookup
  }

  if (noun === "room") {
    const room = positional[2];
    if (verb === "ls") return dumpGet(await get("/groups"));
    if (verb === "get") { if (!room) return { code: 1, out: "usage: squad room get <room>" }; return dumpGet(await get(`/groups/${room}`)); }
    if (verb === "create") {
      if (!room) return { code: 1, out: "usage: squad room create <room>" };
      const id = await me(); if (!id) return noId;
      return dumpRpc(await rpc("room.create", { room }, id));
    }
    if (verb === "rm") {
      if (!room) return { code: 1, out: "usage: squad room rm <room>" };
      const id = await me(); if (!id) return noId;
      return dumpRpc(await rpc("room.delete", { room }, id));
    }
    return { code: 1, out: `unknown: squad room ${verb ?? ""}` };
  }

  if (noun === "member") {
    if (verb === "ls") { const room = positional[2]; if (!room) return { code: 1, out: "usage: squad member ls <room>" }; return dumpGet(await get(`/groups/${room}/members`)); }
    if (verb === "add") {
      const id = positional[2], room = positional[3];
      if (!id || !room) return { code: 1, out: "usage: squad member add <id> <room>" };
      const meId = await me(); if (!meId) return noId;
      return dumpRpc(await rpc("member.add", { room, agent: id }, meId));
    }
    if (verb === "rename") {
      const id = positional[2], to = positional[3];
      if (!id || !to) return { code: 1, out: "usage: squad member rename <id> <new>" };
      return dumpRpc(await rpc("agent.rename", { to }, id)); // rename runs AS the target id
    }
    if (verb === "rm") {
      const id = positional[2], room = positional[3];
      if (!id || !room) return { code: 1, out: "usage: squad member rm <id> <room>" };
      const meId = await me(); if (!meId) return noId;
      return dumpRpc(await rpc("member.remove", { room, agent: id }, meId));
    }
    return { code: 1, out: `unknown: squad member ${verb ?? ""}` };
  }

  if (noun === "msg") {
    const room = positional[2];
    const meId = await me();
    if (verb === "send") {
      if (!room) return { code: 1, out: "usage: squad msg send <room> <text...> [--to a,b]" };
      if (!meId) return noId;
      const to = flags.to ? flags.to.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
      return dumpRpc(await rpc("msg.send", { room, text: positional.slice(3).join(" "), to }, meId));
    }
    if (verb === "read") {
      if (!room) return { code: 1, out: "usage: squad msg read <room>" };
      if (!meId) return noId;
      const inbox = await (await get(`/inbox?agent=${encodeURIComponent(meId)}`)).json() as any[];
      const e = inbox.find((x) => x.group === room);
      if (!e) {
        const probe = await get(`/groups/${room}/messages?since=0`);
        if (!probe.ok) return { code: 1, out: (await probe.text()).trim() };
        return { code: 0, out: "[]" };
      }
      const all = await (await get(`/groups/${room}/messages?since=${e.cursor}`)).text();
      await rpc("cursor.advance", { room, seq: e.latestSeq }, meId);
      return { code: 0, out: all.trim() };
    }
    if (verb === "inbox") { if (!meId) return noId; return dumpGet(await get(`/inbox?agent=${encodeURIComponent(meId)}`)); }
    return { code: 1, out: `unknown: squad msg ${verb ?? ""}` };
  }

  if (noun === "status") return dumpGet(await get("/health"));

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
        // Compiled standalone binary (`bun build --compile`) → re-exec self; dev → spawn `bun <script> serve`.
        const compiled = import.meta.path.startsWith("/$bunfs");
        const cmd = compiled ? [process.execPath, "serve"] : ["bun", import.meta.path, "serve"];
        Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore", stdin: "ignore" }).unref();
      },
      waitMs: 5000, sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    });
    const res = await main(argv, { ...process.env, SQUAD_SERVER_URL: baseUrl }, (req) => fetch(req));
    if (res.exec && res.code === 0) {
      // Hand this pane over to the launched program (goose session), inheriting the TTY. Bun has no
      // execvp, so we stay as a thin parent and just await the child. Ignore terminal signals here so
      // Ctrl-C / SIGTERM reach the child TUI (which owns the raw-mode terminal) instead of killing us
      // first — we exit only when the child does. (TTY raw-mode integrity to be verified on target.)
      try {
        process.on("SIGINT", () => {});
        process.on("SIGTERM", () => {});
        const child = Bun.spawn(res.exec, { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
        process.exit(await child.exited);
      } catch {
        process.stderr.write(`squad goose: cannot launch '${res.exec[0]}' (not on PATH? set GOOSE_BIN)\n`);
        process.exit(127);
      }
    }
    process.stdout.write(res.out + "\n");
    process.exit(res.code);
  }
}
