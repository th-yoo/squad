import { randomUUID } from "node:crypto";

type FetchLike = (req: Request) => Promise<Response>;
interface CliEnv { A2A_SERVER_URL?: string; A2A_TOKEN?: string; A2A_AGENT_ID?: string; }
export interface CliResult { code: number; out: string }

function parseFlags(argv: string[]): { positional: string[]; flags: Record<string, string> } {
  const positional: string[] = []; const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) { flags[a.slice(2)] = argv[++i] ?? ""; }
    else positional.push(a);
  }
  return { positional, flags };
}

export async function main(argv: string[], env: CliEnv, fetchImpl: FetchLike = (r) => fetch(r)): Promise<CliResult> {
  const base = env.A2A_SERVER_URL ?? "http://127.0.0.1:4319";
  const token = env.A2A_TOKEN ?? "";
  const call = async (method: string, path: string, body?: unknown): Promise<Response> =>
    fetchImpl(new Request(base + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
  const ok = (r: Response, out: string): CliResult => ({ code: r.ok ? 0 : 1, out });
  const dump = async (r: Response): Promise<CliResult> => ok(r, (await r.text()).trim());

  const [cmd, sub] = argv;
  const { flags } = parseFlags(argv);

  if (cmd === "register") return dump(await call("POST", "/agents", JSON.parse(flags.card ?? "{}")));
  if (cmd === "channel" && sub === "create")
    return dump(await call("POST", "/channels", { name: flags.name, members: (flags.members ?? "").split(",").filter(Boolean) }));
  if (cmd === "dm") return dump(await call("POST", "/channels/dm", { a: env.A2A_AGENT_ID, b: argv[1] }));
  if (cmd === "send")
    return dump(await call("POST", `/channels/${flags.channel}/messages`,
      { id: flags.id ?? randomUUID(), text: flags.text, inReplyTo: flags.reply ?? null }));
  if (cmd === "inbox") return dump(await call("GET", "/inbox"));
  if (cmd === "fetch") return dump(await call("GET", `/channels/${flags.channel}/messages?since=${flags.since ?? "0"}`));
  if (cmd === "read") {
    const inbox = await (await call("GET", "/inbox")).json() as any[];
    const entry = inbox.find((e) => e.channelId === flags.channel);
    if (!entry) return { code: 0, out: "[]" };
    const all = await (await call("GET", `/channels/${flags.channel}/messages?since=${entry.cursor}`)).text();
    await call("POST", "/cursors", { channelId: flags.channel, lastSeq: entry.latestSeq });
    return { code: 0, out: all.trim() };
  }
  if (cmd === "watch") return { code: 0, out: `watch ${flags.channel ?? "all"} (stream via GET ${base}/events)` };
  if (cmd === "budget" && sub === "grant")
    return dump(await call("POST", "/budget", { channelId: flags.channel, turns: Number(flags.turns ?? "0") }));

  return { code: 1, out: `unknown command: ${argv.join(" ")}` };
}

if (import.meta.main) {
  const res = await main(process.argv.slice(2), process.env as CliEnv);
  process.stdout.write(res.out + "\n");
  process.exit(res.code);
}
