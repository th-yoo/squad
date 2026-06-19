#!/usr/bin/env bun

type FetchLike = (req: Request) => Promise<Response>;
interface CliEnv { SQUAD_SERVER_URL?: string; SQUAD_AGENT_ID?: string; TMUX_PANE?: string; TMUX?: string; }
export interface CliResult { code: number; out: string }

function parseFlags(argv: string[]): { positional: string[]; flags: Record<string, string> } {
  const positional: string[] = []; const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) flags[a.slice(2)] = argv[++i] ?? "";
    else positional.push(a);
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
    return dumpRpc(await rpc("room.join", { room, pane, socket }, name));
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
    process.stdout.write(res.out + "\n");
    process.exit(res.code);
  }
}
