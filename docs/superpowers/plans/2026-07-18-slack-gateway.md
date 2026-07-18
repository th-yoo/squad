# Slack Gateway Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Full-duplex Slack ↔ Claude Code bridge: a `slack-gateway` daemon that injects Slack messages into claude tmux sessions via the squad bus and mirrors session activity (assistant text + tool one-liners + blocking prompts) back to Slack, spawning sessions on demand.

**Architecture:** Separate daemon in the squad repo (`src/gateway/`), a *client* of the squad server over its public HTTP API — it never imports squad server internals (`db.ts`, `deliver.ts`, `http.ts`); the only cross-imports are `types.ts`-level types and the `Run` type from `pty.ts`. Inbound: Slack Socket Mode event → squad `msg.send` as seated member → squad's pty delivery injects. Outbound: CC hooks POST to a localhost listener → transcript JSONL tail → rendered to Slack. Spec: `docs/superpowers/specs/2026-07-18-slack-gateway-design.md`.

**Tech Stack:** Bun + TypeScript, `bun:test`, `@slack/bolt` (Socket Mode; gateway-only dependency), zod (already present), tmux.

## Global Constraints

- Runtime: Bun; tests via `bun test` from repo root `/Users/yoo/z2/squad`.
- Gateway code lives under `src/gateway/`; tests under `test/gateway/`.
- Gateway MUST NOT import `src/db.ts`, `src/deliver.ts`, `src/http.ts`, `src/channels.ts`, `src/registry.ts` at runtime. Allowed: `src/types.ts` types, `type Run` from `src/pty.ts`, and `src/serverLifecycle.ts` (client-side bus discovery/auto-start plumbing, used by the CLI too). (Tests MAY import server modules to build an in-process squad app.)
- Every external effect (fetch, tmux, fs, Slack, clock) is injected as a parameter with a production default, mirroring `cli/squad.ts` (`fetchImpl`) and `pty.ts` (`Run`).
- Squad RPC identity rides in params as `as` (see `src/http.ts` P schemas). Default inbound member id: `yoo`. Member/agent ids must match `/^[a-z0-9_-]+$/` (`normalizeId`).
- Hook listener binds `127.0.0.1` only. Default port 4321.
- Conventional commits: `feat(gateway): …`, `test(gateway): …`, `docs(gateway): …`.
- Copy rules: tool one-liner prefix `⚡ `, tool error prefix `⚠️ `, notification prefix `🔔 `. Slack chunk limit 3900 chars.

---

### Task 1: Gateway types + config/routing

**Files:**
- Create: `src/gateway/types.ts`
- Create: `src/gateway/config.ts`
- Test: `test/gateway/config.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: `GatewayConfig`, `ChannelRoute`, `RenderAction` (types); `parseGatewayConfig(raw: string | null, home: string): GatewayConfig`; `routeForChannel(cfg: GatewayConfig, channel: string): ChannelRoute | null`; `channelForCwd(cfg: GatewayConfig, cwd: string): string | null`.

- [ ] **Step 1: Write the failing test**

```ts
// test/gateway/config.test.ts
import { test, expect } from "bun:test";
import { parseGatewayConfig, routeForChannel, channelForCwd } from "../../src/gateway/config.ts";

const HOME = "/Users/u";
const RAW = JSON.stringify({
  allowUsers: ["U0AAA"],
  channels: {
    "cc-meta-harness": { room: "meta-harness", workdir: "~/z2/meta-harness" },
    "cc-squad": { room: "squad", workdir: "/abs/squad" },
  },
});

test("parseGatewayConfig applies defaults and expands ~ in workdirs", () => {
  const cfg = parseGatewayConfig(RAW, HOME);
  expect(cfg.port).toBe(4321);
  expect(cfg.squadUrl).toBe("http://127.0.0.1:4319");
  expect(cfg.member).toBe("yoo");
  expect(cfg.allowUsers).toEqual(["U0AAA"]);
  expect(cfg.channels["cc-meta-harness"]!.workdir).toBe("/Users/u/z2/meta-harness");
  expect(cfg.channels["cc-squad"]!.workdir).toBe("/abs/squad");
});

test("parseGatewayConfig on null/garbage returns empty config (no channels)", () => {
  expect(parseGatewayConfig(null, HOME).channels).toEqual({});
  expect(parseGatewayConfig("not json", HOME).channels).toEqual({});
});

test("routeForChannel maps by channel name; unmapped → null", () => {
  const cfg = parseGatewayConfig(RAW, HOME);
  expect(routeForChannel(cfg, "cc-squad")).toEqual({ room: "squad", workdir: "/abs/squad" });
  expect(routeForChannel(cfg, "random")).toBeNull();
});

test("channelForCwd matches expanded workdir exactly", () => {
  const cfg = parseGatewayConfig(RAW, HOME);
  expect(channelForCwd(cfg, "/Users/u/z2/meta-harness")).toBe("cc-meta-harness");
  expect(channelForCwd(cfg, "/Users/u/z2/meta-harness/sub")).toBeNull();
  expect(channelForCwd(cfg, "/elsewhere")).toBeNull();
});

test("invalid route entries are dropped, valid ones kept (room must be a squad id)", () => {
  const raw = JSON.stringify({ channels: {
    good: { room: "ok_room-1", workdir: "/w" },
    bad: { room: "NOT VALID!", workdir: "/w" },   // violates squad's [a-z0-9_-]+ id pattern
    worse: { room: "x" },                          // missing workdir
  } });
  expect(Object.keys(parseGatewayConfig(raw, HOME).channels)).toEqual(["good"]);
  // member is a squad id too — invalid values fall back rather than 401 at RPC time
  expect(parseGatewayConfig(JSON.stringify({ member: "Bad Id!" }), HOME).member).toBe("yoo");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd /Users/yoo/z2/squad && bun test test/gateway/config.test.ts`
Expected: FAIL — cannot resolve `../../src/gateway/config.ts`.

- [ ] **Step 3: Write the implementation**

```ts
// src/gateway/types.ts
/** Slack-channel → squad-room/workdir binding (spec: config map). */
export interface ChannelRoute { room: string; workdir: string; }

export interface GatewayConfig {
  port: number;                              // hook listener (127.0.0.1 only)
  squadUrl: string;                          // squad daemon base URL
  member: string;                            // squad member id for inbound sends
  allowUsers: string[];                      // Slack user ids allowed to drive sessions; empty = deny all
  channels: Record<string, ChannelRoute>;    // slack channel NAME (no '#') → route
}

/** One renderable unit extracted from a transcript line. */
export type RenderAction =
  | { type: "text"; text: string }   // assistant prose — posted in full
  | { type: "tool"; line: string };  // one-liner, batched into a per-turn message
```

```ts
// src/gateway/config.ts
import { z } from "zod";
import type { ChannelRoute, GatewayConfig } from "./types.ts";

// room feeds squad's normalizeId/group name — enforce its pattern at config load, not at RPC time.
const Route = z.object({ room: z.string().regex(/^[a-z0-9_-]+$/), workdir: z.string().min(1) });
const Cfg = z.object({
  port: z.number().int().optional(),
  squadUrl: z.string().optional(),
  member: z.string().optional(),
  allowUsers: z.array(z.string()).optional(),
  channels: z.record(z.unknown()).optional(),
});

const expand = (p: string, home: string) => (p === "~" || p.startsWith("~/")) ? home + p.slice(1) : p;

/** Parse the gateway config file body. Invalid raw → safe empty config; invalid routes → dropped. */
export function parseGatewayConfig(raw: string | null, home: string): GatewayConfig {
  let j: unknown = {};
  if (raw !== null) { try { j = JSON.parse(raw); } catch { j = {}; } }
  const p = Cfg.safeParse(j);
  const c = p.success ? p.data : {};
  const channels: Record<string, ChannelRoute> = {};
  for (const [name, r] of Object.entries(c.channels ?? {})) {
    const v = Route.safeParse(r);
    if (v.success) channels[name] = { room: v.data.room, workdir: expand(v.data.workdir, home) };
  }
  return {
    port: c.port ?? 4321,
    squadUrl: c.squadUrl ?? "http://127.0.0.1:4319",
    // member is a squad id too — an invalid one would only surface as an opaque 401 at RPC time
    member: c.member && /^[a-z0-9_-]+$/.test(c.member) ? c.member : "yoo",
    allowUsers: c.allowUsers ?? [],
    channels,
  };
}

export function routeForChannel(cfg: GatewayConfig, channel: string): ChannelRoute | null {
  return cfg.channels[channel] ?? null;
}

/** Which mapped channel (if any) does a CC session with this cwd belong to? Exact match. */
export function channelForCwd(cfg: GatewayConfig, cwd: string): string | null {
  for (const [name, r] of Object.entries(cfg.channels)) if (r.workdir === cwd) return name;
  return null;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test test/gateway/config.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add src/gateway/types.ts src/gateway/config.ts test/gateway/config.test.ts
git commit -m "feat(gateway): config parsing + channel/cwd routing"
```

---

### Task 2: Transcript tailer

**Files:**
- Create: `src/gateway/tail.ts`
- Test: `test/gateway/tail.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: `readNew(path: string, offset: number): Promise<{ lines: unknown[]; offset: number }>` — parses complete JSONL lines from byte `offset`; the returned offset only advances past newline-terminated lines (a partial trailing line is left for the next call). Byte-accurate (multibyte-safe): the split is done on the raw Buffer, not a decoded string.

- [ ] **Step 1: Write the failing test**

```ts
// test/gateway/tail.test.ts
import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readNew } from "../../src/gateway/tail.ts";

const tmp = () => join(mkdtempSync(join(tmpdir(), "gw-tail-")), "t.jsonl");

test("reads complete lines, skips garbage, advances offset", async () => {
  const p = tmp();
  writeFileSync(p, `{"a":1}\nnot json\n{"b":2}\n`);
  const r = await readNew(p, 0);
  expect(r.lines).toEqual([{ a: 1 }, { b: 2 }]);
  const r2 = await readNew(p, r.offset);
  expect(r2.lines).toEqual([]);           // nothing new
  expect(r2.offset).toBe(r.offset);
});

test("partial trailing line is not consumed until its newline arrives", async () => {
  const p = tmp();
  writeFileSync(p, `{"a":1}\n{"half":`);
  const r = await readNew(p, 0);
  expect(r.lines).toEqual([{ a: 1 }]);
  appendFileSync(p, `1}\n`);
  const r2 = await readNew(p, r.offset);
  expect(r2.lines).toEqual([{ half: 1 }]);
});

test("multibyte content around the read boundary survives", async () => {
  const p = tmp();
  writeFileSync(p, `{"t":"한글 텍스트 ❯"}\n`);
  const r = await readNew(p, 0);
  expect(r.lines).toEqual([{ t: "한글 텍스트 ❯" }]);
  appendFileSync(p, `{"t":"두번째 ⚡"}\n`);
  const r2 = await readNew(p, r.offset);
  expect(r2.lines).toEqual([{ t: "두번째 ⚡" }]);
});

test("shrunk file (rotation) resets to 0 and re-reads", async () => {
  const p = tmp();
  writeFileSync(p, `{"a":1}\n{"b":2}\n`);
  const r = await readNew(p, 0);
  writeFileSync(p, `{"c":3}\n`);          // smaller than r.offset
  const r2 = await readNew(p, r.offset);
  expect(r2.lines).toEqual([{ c: 3 }]);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/gateway/tail.test.ts`
Expected: FAIL — cannot resolve `../../src/gateway/tail.ts`.

- [ ] **Step 3: Write the implementation**

```ts
// src/gateway/tail.ts
import { open } from "node:fs/promises";

export interface TailResult { lines: unknown[]; offset: number; }

/**
 * Read newline-terminated JSONL lines from byte `offset`. Offsets are BYTES and the line split is
 * done on the raw Buffer (0x0A), so multibyte JSON never gets torn by string indexing. A partial
 * trailing line stays unconsumed. size < offset (rotated/replaced file) → restart from 0.
 */
export async function readNew(path: string, offset: number): Promise<TailResult> {
  const fh = await open(path, "r");
  try {
    const size = (await fh.stat()).size;
    let from = offset;
    if (size < from) from = 0;
    if (size === from) return { lines: [], offset: from };
    const buf = Buffer.alloc(size - from);
    // honor the actual bytesRead — a single read() is not guaranteed to fill the buffer
    const { bytesRead } = await fh.read(buf, 0, buf.length, from);
    const data = buf.subarray(0, bytesRead);
    const lastNl = data.lastIndexOf(0x0a);
    if (lastNl === -1) return { lines: [], offset: from };
    const lines: unknown[] = [];
    for (const l of data.subarray(0, lastNl).toString("utf8").split("\n")) {
      const t = l.trim();
      if (!t) continue;
      try { lines.push(JSON.parse(t)); } catch { /* torn or non-JSON line — skip */ }
    }
    return { lines, offset: from + lastNl + 1 };
  } finally { await fh.close(); }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test test/gateway/tail.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add src/gateway/tail.ts test/gateway/tail.test.ts
git commit -m "feat(gateway): byte-accurate transcript JSONL tailer"
```

---

### Task 3: Transcript renderer

**Files:**
- Create: `src/gateway/render.ts`
- Test: `test/gateway/render.test.ts`

**Interfaces:**
- Consumes: `RenderAction` from `src/gateway/types.ts`.
- Produces: `renderLine(line: unknown): RenderAction[]`; `summarizeToolUse(name: string, input: Record<string, unknown>): string`.

Transcript line shapes this handles (CC session JSONL):
- `{"type":"assistant","message":{"content":[{"type":"text","text":…}|{"type":"thinking",…}|{"type":"tool_use","name":…,"input":{…}}]}}`
- `{"type":"user","message":{"content":[{"type":"tool_result","is_error":true,"content":…}]}}` (string content or array of `{type:"text",text}` blocks)
- anything else (`system`, `summary`, `progress`, string-content user lines, `isSidechain:true` lines) → `[]`.

- [ ] **Step 1: Write the failing test**

```ts
// test/gateway/render.test.ts
import { test, expect } from "bun:test";
import { renderLine, summarizeToolUse } from "../../src/gateway/render.ts";

const asst = (content: unknown[]) => ({ type: "assistant", message: { role: "assistant", content } });

test("assistant text block → text action; thinking omitted", () => {
  const a = renderLine(asst([{ type: "thinking", thinking: "hmm" }, { type: "text", text: "done: 3 tests pass" }]));
  expect(a).toEqual([{ type: "text", text: "done: 3 tests pass" }]);
});

test("tool_use → ⚡ one-liner with per-tool summary", () => {
  const a = renderLine(asst([{ type: "tool_use", name: "Bash", input: { command: "bun test", description: "Run tests" } }]));
  expect(a).toEqual([{ type: "tool", line: "⚡ Bash: Run tests" }]);
});

test("summarizeToolUse rules", () => {
  expect(summarizeToolUse("Bash", { command: "bun test" })).toBe("bun test");
  expect(summarizeToolUse("Bash", { command: "x".repeat(200) })).toBe("x".repeat(80) + "…");
  expect(summarizeToolUse("Edit", { file_path: "/a/b.ts" })).toBe("/a/b.ts");
  expect(summarizeToolUse("Write", { file_path: "/a/b.ts" })).toBe("/a/b.ts");
  expect(summarizeToolUse("Read", { file_path: "/a/b.ts" })).toBe("/a/b.ts");
  expect(summarizeToolUse("Grep", { pattern: "foo.*bar" })).toBe("foo.*bar");
  expect(summarizeToolUse("Task", { description: "explore repo" })).toBe("explore repo");
  expect(summarizeToolUse("Mystery", { x: 1 })).toBe("");
});

test("tool_result with is_error → ⚠️ line (string and block-array contents)", () => {
  const u1 = { type: "user", message: { role: "user", content: [{ type: "tool_result", is_error: true, content: "boom\nline2" }] } };
  expect(renderLine(u1)).toEqual([{ type: "tool", line: "⚠️ tool error: boom line2" }]);
  const u2 = { type: "user", message: { role: "user", content: [{ type: "tool_result", is_error: true, content: [{ type: "text", text: "bad" }] }] } };
  expect(renderLine(u2)).toEqual([{ type: "tool", line: "⚠️ tool error: bad" }]);
});

test("successful tool_result, plain user prompts, meta lines, sidechains → nothing", () => {
  expect(renderLine({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } })).toEqual([]);
  expect(renderLine({ type: "user", message: { role: "user", content: "hello" } })).toEqual([]);
  expect(renderLine({ type: "system", subtype: "info" })).toEqual([]);
  expect(renderLine({ type: "summary", summary: "…" })).toEqual([]);
  expect(renderLine({ isSidechain: true, type: "assistant", message: { content: [{ type: "text", text: "x" }] } })).toEqual([]);
  expect(renderLine("garbage")).toEqual([]);
  expect(renderLine(null)).toEqual([]);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/gateway/render.test.ts`
Expected: FAIL — cannot resolve `../../src/gateway/render.ts`.

- [ ] **Step 3: Write the implementation**

```ts
// src/gateway/render.ts
import type { RenderAction } from "./types.ts";

const flat = (s: string) => s.replace(/\s*\n\s*/g, " ").trim();
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…" : s);

/** Per-tool one-liner summary. Unknown tools → "" (the line is just "⚡ Name"). */
export function summarizeToolUse(name: string, input: Record<string, unknown>): string {
  const s = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : null);
  switch (name) {
    case "Bash": return s("description") ?? cut(flat(s("command") ?? ""), 80);
    case "Edit": case "Write": case "Read": case "NotebookEdit": return s("file_path") ?? "";
    case "Grep": case "Glob": return s("pattern") ?? "";
    case "Task": case "Agent": case "Skill": return s("description") ?? s("skill") ?? "";
    default: return "";
  }
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content.map((b) => (b && typeof b === "object" && (b as any).type === "text" ? String((b as any).text ?? "") : "")).join(" ");
  return "";
}

/** Transcript JSONL line → renderable actions. Unknown/meta/sidechain lines render to nothing. */
export function renderLine(line: unknown): RenderAction[] {
  if (!line || typeof line !== "object") return [];
  const l = line as any;
  if (l.isSidechain === true) return [];
  const content = l.message?.content;
  if (!Array.isArray(content)) return [];
  const out: RenderAction[] = [];
  if (l.type === "assistant") {
    for (const b of content) {
      if (b?.type === "text" && typeof b.text === "string" && b.text.trim())
        out.push({ type: "text", text: b.text });
      else if (b?.type === "tool_use" && typeof b.name === "string") {
        const sum = summarizeToolUse(b.name, b.input ?? {});
        out.push({ type: "tool", line: `⚡ ${b.name}${sum ? `: ${sum}` : ""}` });
      }
    }
  } else if (l.type === "user") {
    for (const b of content)
      if (b?.type === "tool_result" && b.is_error === true)
        out.push({ type: "tool", line: `⚠️ tool error: ${cut(flat(resultText(b.content)), 120)}` });
  }
  return out;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test test/gateway/render.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add src/gateway/render.ts test/gateway/render.test.ts
git commit -m "feat(gateway): transcript line → Slack render actions"
```

---

### Task 4: Hook listener app

**Files:**
- Create: `src/gateway/hookServer.ts`
- Test: `test/gateway/hookServer.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: `HookEvent` type; `buildHookApp(onEvent: (e: HookEvent) => void | Promise<void>): (req: Request) => Promise<Response>` — same handler-factory shape as `buildApp` in `src/http.ts`, servable by `Bun.serve` and directly callable in tests. The handler AWAITS `onEvent` before responding (makes tests deterministic; the hook-side `curl --max-time 1` caps real-world wait).

- [ ] **Step 1: Write the failing test**

```ts
// test/gateway/hookServer.test.ts
import { test, expect } from "bun:test";
import { buildHookApp, type HookEvent } from "../../src/gateway/hookServer.ts";

const post = (app: (r: Request) => Promise<Response>, body: unknown) =>
  app(new Request("http://x/hook", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

test("valid hook POST invokes onEvent and returns 200", async () => {
  const seen: HookEvent[] = [];
  const app = buildHookApp((e) => seen.push(e));
  const r = await post(app, { hook_event_name: "Stop", session_id: "s1", transcript_path: "/t.jsonl", cwd: "/w" });
  expect(r.status).toBe(200);
  expect(seen).toEqual([{ hook_event_name: "Stop", session_id: "s1", transcript_path: "/t.jsonl", cwd: "/w" }]);
});

test("malformed body still returns 200 (hooks must never fail) and does not invoke onEvent", async () => {
  const seen: HookEvent[] = [];
  const app = buildHookApp((e) => seen.push(e));
  const bad = await app(new Request("http://x/hook", { method: "POST", body: "not json" }));
  expect(bad.status).toBe(200);
  const missing = await post(app, { session_id: "s1" }); // no hook_event_name
  expect(missing.status).toBe(200);
  expect(seen).toEqual([]);
});

test("a throwing onEvent is swallowed — response is still 200", async () => {
  const app = buildHookApp(() => { throw new Error("handler bug"); });
  const r = await post(app, { hook_event_name: "Stop", session_id: "s1" });
  expect(r.status).toBe(200);
});

test("GET /health ok; anything else 404", async () => {
  const app = buildHookApp(() => {});
  expect((await app(new Request("http://x/health"))).status).toBe(200);
  expect((await app(new Request("http://x/other"))).status).toBe(404);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/gateway/hookServer.test.ts`
Expected: FAIL — cannot resolve `../../src/gateway/hookServer.ts`.

- [ ] **Step 3: Write the implementation**

```ts
// src/gateway/hookServer.ts
import { z } from "zod";

const Hook = z.object({
  hook_event_name: z.string(),
  session_id: z.string(),
  transcript_path: z.string().optional(),
  cwd: z.string().optional(),
  message: z.string().optional(),
}).passthrough();
export type HookEvent = z.infer<typeof Hook>;

/**
 * Localhost listener CC hooks POST into. ALWAYS 200 on /hook — a hook curl must never surface an
 * error into a Claude Code session, whatever the gateway's state. onEvent is AWAITED so a caller
 * (and tests) can rely on processing being done when the response lands; the hook shim's
 * `curl --max-time 1` bounds what a real session ever waits.
 */
export function buildHookApp(onEvent: (e: HookEvent) => void | Promise<void>): (req: Request) => Promise<Response> {
  const ok = new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
  return async (req: Request): Promise<Response> => {
    const path = new URL(req.url).pathname;
    if (req.method === "POST" && path === "/hook") {
      try {
        const p = Hook.safeParse(await req.json());
        if (p.success) await onEvent(p.data);
      } catch { /* unparseable body or handler bug — swallow */ }
      return ok.clone();
    }
    if (req.method === "GET" && path === "/health") return ok.clone();
    return new Response("not found", { status: 404 });
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test test/gateway/hookServer.test.ts`
Expected: PASS (4 tests). Note the third test passes because `onEvent` is called inside the `try`.

- [ ] **Step 5: Commit**

```bash
git add src/gateway/hookServer.ts test/gateway/hookServer.test.ts
git commit -m "feat(gateway): localhost hook listener (always-200)"
```

---

### Task 5: Squad client

**Files:**
- Create: `src/gateway/squadClient.ts`
- Test: `test/gateway/squadClient.test.ts`

**Interfaces:**
- Consumes: squad's HTTP surface (`POST /rpc` methods `room.join`, `msg.send`; `GET /groups/:room/members`) — see `src/http.ts:25-35`.
- Produces:

```ts
type FetchLike = (req: Request) => Promise<Response>;
interface SquadClient {
  ensureSeat(room: string): Promise<void>;                     // create-or-join room as cfg.member, pane=null
  send(room: string, text: string): Promise<void>;             // msg.send as cfg.member
  joinPane(room: string, agent: string, pane: string, socket: string | null): Promise<void>; // seat a spawned pane
  hasPaneMember(room: string): Promise<boolean>;               // any online member with a pane?
}
makeSquadClient(base: string, member: string, fetchImpl?: FetchLike): SquadClient
```

- [ ] **Step 1: Write the failing test** (drives the client against squad's REAL in-process app, like `test/cli.test.ts`)

```ts
// test/gateway/squadClient.test.ts
import { test, expect } from "bun:test";
import { freshDb } from "../helpers.ts";
import { buildApp } from "../../src/http.ts";
import { makeSquadClient } from "../../src/gateway/squadClient.ts";

function harness() {
  const db = freshDb();
  const app = buildApp({ db, cfg: { inboxPeek: 20 }, now: () => 1 });
  const client = makeSquadClient("http://x", "yoo", (req) => app(req));
  return { db, app, client };
}

test("ensureSeat + send: message lands in the room from member yoo", async () => {
  const { client, app } = harness();
  await client.ensureSeat("meta-harness");
  await client.send("meta-harness", "hello from slack");
  const r = await app(new Request("http://x/groups/meta-harness/messages?since=0"));
  const msgs = (await r.json()) as any[];
  expect(msgs.length).toBe(1);
  expect(msgs[0].senderId).toBe("yoo");
  expect(msgs[0].content.text).toBe("hello from slack");
});

test("ensureSeat is idempotent (second call does not throw or duplicate)", async () => {
  const { client, app } = harness();
  await client.ensureSeat("r");
  await client.ensureSeat("r");
  const members = (await (await app(new Request("http://x/groups/r/members"))).json()) as any[];
  expect(members.filter((m) => m.agentId === "yoo").length).toBe(1);
});

test("hasPaneMember: false for seat-only room, true once a pane member joins", async () => {
  const { client } = harness();
  await client.ensureSeat("r");
  expect(await client.hasPaneMember("r")).toBe(false);
  await client.joinPane("r", "r-agent", "%7", null);
  expect(await client.hasPaneMember("r")).toBe(true);
});

test("hasPaneMember on a nonexistent room → false (no throw)", async () => {
  const { client } = harness();
  expect(await client.hasPaneMember("nope")).toBe(false);
});

test("send to a room it never seated → throws with the squad error message", async () => {
  const { client } = harness();
  await expect(client.send("ghost", "x")).rejects.toThrow(/no such group/);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/gateway/squadClient.test.ts`
Expected: FAIL — cannot resolve `../../src/gateway/squadClient.ts`.

- [ ] **Step 3: Write the implementation**

```ts
// src/gateway/squadClient.ts
/**
 * Thin client of the squad daemon's PUBLIC HTTP API — the gateway's only doorway into squad.
 * Identity rides in params as `as` (localhost trust), exactly like cli/squad.ts.
 */
export type FetchLike = (req: Request) => Promise<Response>;

export interface SquadClient {
  ensureSeat(room: string): Promise<void>;
  send(room: string, text: string): Promise<void>;
  joinPane(room: string, agent: string, pane: string, socket: string | null): Promise<void>;
  hasPaneMember(room: string): Promise<boolean>;
}

export function makeSquadClient(base: string, member: string, fetchImpl: FetchLike = (r) => fetch(r)): SquadClient {
  const rpc = async (method: string, params: Record<string, unknown>, as: string): Promise<unknown> => {
    const r = await fetchImpl(new Request(`${base}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: 1, method, params: { ...params, as } }),
    }));
    const j = (await r.json()) as { result?: unknown; error?: { message?: string } };
    if (j.error) throw new Error(`${method}: ${j.error.message ?? JSON.stringify(j.error)}`);
    return j.result;
  };
  return {
    // room.join is create-or-join and idempotent on cursors; pane=null = seat without a pane.
    ensureSeat: async (room) => { await rpc("room.join", { room, pane: null }, member); },
    send: async (room, text) => { await rpc("msg.send", { room, text }, member); },
    joinPane: async (room, agent, pane, socket) => { await rpc("room.join", { room, pane, socket, kind: "claude" }, agent); },
    hasPaneMember: async (room) => {
      const r = await fetchImpl(new Request(`${base}/groups/${encodeURIComponent(room)}/members`));
      if (!r.ok) return false;
      const members = (await r.json()) as Array<{ pane: string | null; status: string }>;
      return members.some((m) => m.pane !== null && m.status === "online");
    },
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test test/gateway/squadClient.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add src/gateway/squadClient.ts test/gateway/squadClient.test.ts
git commit -m "feat(gateway): squad HTTP client (seat, send, joinPane, liveness)"
```

---

### Task 6: tmux spawn + capture

**Files:**
- Create: `src/gateway/spawn.ts`
- Test: `test/gateway/spawn.test.ts`

**Interfaces:**
- Consumes: `type Run` from `src/pty.ts` (`(args: string[]) => { stdout: string; exitCode: number }`) — type-only import; production `Run` is defined locally here (4 lines), NOT imported from pty internals.
- Produces: `tmuxRun: Run`; `sessionExists(run, session): boolean`; `resolvePane(run, session): string` (first pane id of a session, throws if none); `spawnClaudeSession(run, session, workdir, claudeBin?): string` (returns pane id, throws on failure); `capturePane(run, session): string`; `waitForPrompt(run, session, timeoutMs, sleep): Promise<boolean>`.

- [ ] **Step 1: Write the failing test**

```ts
// test/gateway/spawn.test.ts
import { test, expect } from "bun:test";
import type { Run } from "../../src/pty.ts";
import { sessionExists, spawnClaudeSession, capturePane, waitForPrompt } from "../../src/gateway/spawn.ts";

/** Scripted fake tmux: maps the subcommand (args[0]) to a canned result; records calls. */
function fakeRun(script: Record<string, { stdout: string; exitCode: number }>): { run: Run; calls: string[][] } {
  const calls: string[][] = [];
  const run: Run = (args) => { calls.push(args); return script[args[0]!] ?? { stdout: "", exitCode: 1 }; };
  return { run, calls };
}

test("sessionExists maps has-session exit code", () => {
  expect(sessionExists(fakeRun({ "has-session": { stdout: "", exitCode: 0 } }).run, "r")).toBe(true);
  expect(sessionExists(fakeRun({}).run, "r")).toBe(false);
});

test("spawnClaudeSession creates detached session in workdir and returns the pane id", () => {
  const { run, calls } = fakeRun({
    "new-session": { stdout: "", exitCode: 0 },
    "list-panes": { stdout: "%7\n", exitCode: 0 },
  });
  expect(spawnClaudeSession(run, "meta-harness", "/w", "claude")).toBe("%7");
  expect(calls[0]).toEqual(["new-session", "-d", "-s", "meta-harness", "-c", "/w", "claude"]);
  expect(calls[1]).toEqual(["list-panes", "-t", "=meta-harness", "-F", "#{pane_id}"]);
});

test("spawnClaudeSession throws when tmux fails or pane can't be resolved", () => {
  expect(() => spawnClaudeSession(fakeRun({}).run, "r", "/w")).toThrow(/new-session failed/);
  const noPane = fakeRun({ "new-session": { stdout: "", exitCode: 0 }, "list-panes": { stdout: "", exitCode: 0 } });
  expect(() => spawnClaudeSession(noPane.run, "r", "/w")).toThrow(/pane/);
});

test("waitForPrompt polls capture-pane until ❯ appears; times out to false", async () => {
  let n = 0;
  const run: Run = (args) => args[0] === "capture-pane"
    ? { stdout: ++n >= 3 ? "welcome\n❯ \n" : "starting…\n", exitCode: 0 }
    : { stdout: "", exitCode: 1 };
  expect(await waitForPrompt(run, "r", 1000, async () => {})).toBe(true);
  expect(n).toBe(3);
  const never: Run = () => ({ stdout: "starting…", exitCode: 0 });
  let clock = 0;
  expect(await waitForPrompt(never, "r", 100, async () => { clock += 60; }, () => clock)).toBe(false);
});

test("capturePane returns pane text, empty on error", () => {
  expect(capturePane(fakeRun({ "capture-pane": { stdout: "hi\n❯", exitCode: 0 } }).run, "r")).toBe("hi\n❯");
  expect(capturePane(fakeRun({}).run, "r")).toBe("");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/gateway/spawn.test.ts`
Expected: FAIL — cannot resolve `../../src/gateway/spawn.ts`.

- [ ] **Step 3: Write the implementation**

```ts
// src/gateway/spawn.ts
import type { Run } from "../pty.ts";

/** Production tmux runner (default-socket tmux; spawned sessions live where the user attaches). */
export const tmuxRun: Run = (args) => {
  const p = Bun.spawnSync(["tmux", ...args]);
  return { stdout: p.stdout?.toString() ?? "", exitCode: p.exitCode };
};

export function sessionExists(run: Run, session: string): boolean {
  return run(["has-session", "-t", `=${session}`]).exitCode === 0;
}

/** First pane id of an existing session (used to ADOPT unregistered sessions — never kill them). */
export function resolvePane(run: Run, session: string): string {
  const p = run(["list-panes", "-t", `=${session}`, "-F", "#{pane_id}"]);
  const pane = p.stdout.trim().split("\n")[0] ?? "";
  if (p.exitCode !== 0 || !pane) throw new Error(`could not resolve pane id for ${session}`);
  return pane;
}

/** Spawn `claude` detached in `workdir` as tmux session `session`; return its pane id. */
export function spawnClaudeSession(run: Run, session: string, workdir: string, claudeBin = "claude"): string {
  const r = run(["new-session", "-d", "-s", session, "-c", workdir, claudeBin]);
  if (r.exitCode !== 0) throw new Error(`tmux new-session failed for ${session}: ${r.stdout}`);
  return resolvePane(run, session);
}

export function capturePane(run: Run, session: string): string {
  const r = run(["capture-pane", "-p", "-t", `=${session}`]);
  return r.exitCode === 0 ? r.stdout : "";
}

/**
 * A freshly spawned claude takes seconds to reach its input prompt; squad's delivery would
 * force-inject after its 4s deadline into a not-yet-ready TUI and the keystrokes would be lost.
 * So the gateway holds the first send until the ❯ prompt is visible (or timeoutMs elapses).
 */
export async function waitForPrompt(
  run: Run, session: string, timeoutMs: number,
  sleep: (ms: number) => Promise<void>, nowFn: () => number = Date.now,
): Promise<boolean> {
  const deadline = nowFn() + timeoutMs;
  while (true) {
    if (capturePane(run, session).includes("❯")) return true;
    if (nowFn() >= deadline) return false;
    await sleep(250);
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test test/gateway/spawn.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add src/gateway/spawn.ts test/gateway/spawn.test.ts
git commit -m "feat(gateway): tmux spawn-if-missing + prompt-readiness wait"
```

---

### Task 7: Slack port — pure helpers + bolt adapter

**Files:**
- Create: `src/gateway/slack.ts`
- Modify: `package.json` (add dependency `@slack/bolt`)
- Test: `test/gateway/slack.test.ts`

**Interfaces:**
- Consumes: `GatewayConfig` from `src/gateway/types.ts`.
- Produces:

```ts
interface InboundMsg { channelName: string; user: string; text: string; }
interface SlackPort {
  start(): Promise<void>;
  post(channelName: string, text: string): Promise<string>;              // → message ts
  update(channelName: string, ts: string, text: string): Promise<void>;
  onMessage(cb: (m: InboundMsg) => void): void;
}
chunkText(text: string, max?: number): string[]                          // newline-preferring split
shouldBridge(ev: { subtype?: string; bot_id?: string; user?: string; text?: string }, allowUsers: string[]): boolean
makeBoltSlack(botToken: string, appToken: string): SlackPort             // thin untested wrapper
```

Only `chunkText`/`shouldBridge` are unit-tested; `makeBoltSlack` is a thin I/O wrapper validated by the manual smoke (spec: Testing).

- [ ] **Step 1: Add the dependency**

Run: `cd /Users/yoo/z2/squad && bun add @slack/bolt`
Expected: `package.json` gains `"@slack/bolt"` under dependencies; `bun.lock` updated.

- [ ] **Step 2: Write the failing test**

```ts
// test/gateway/slack.test.ts
import { test, expect } from "bun:test";
import { chunkText, shouldBridge } from "../../src/gateway/slack.ts";

test("chunkText: short text is one chunk; long text splits preferring newlines", () => {
  expect(chunkText("hi")).toEqual(["hi"]);
  const text = "a".repeat(10) + "\n" + "b".repeat(10) + "\n" + "c".repeat(10);
  expect(chunkText(text, 25)).toEqual(["a".repeat(10) + "\n" + "b".repeat(10), "c".repeat(10)]);
});

test("chunkText: a single unbreakable run hard-splits at max", () => {
  const chunks = chunkText("x".repeat(50), 20);
  expect(chunks).toEqual(["x".repeat(20), "x".repeat(20), "x".repeat(10)]);
});

test("shouldBridge: allows plain user messages from allowlisted users only", () => {
  expect(shouldBridge({ user: "U1", text: "hi" }, ["U1"])).toBe(true);
  expect(shouldBridge({ user: "U2", text: "hi" }, ["U1"])).toBe(false);
  expect(shouldBridge({ user: "U1", text: "hi" }, [])).toBe(false); // empty allowlist = deny all
});

test("shouldBridge: rejects bots, subtypes, and empty text", () => {
  expect(shouldBridge({ user: "U1", text: "hi", bot_id: "B1" }, ["U1"])).toBe(false);
  expect(shouldBridge({ user: "U1", text: "hi", subtype: "message_changed" }, ["U1"])).toBe(false);
  expect(shouldBridge({ user: "U1", text: "" }, ["U1"])).toBe(false);
  expect(shouldBridge({ user: "U1" }, ["U1"])).toBe(false);
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `bun test test/gateway/slack.test.ts`
Expected: FAIL — cannot resolve `../../src/gateway/slack.ts`.

- [ ] **Step 4: Write the implementation**

```ts
// src/gateway/slack.ts
/** Raw-enough inbound event: subtype/bot_id ride along so the shouldBridge policy can see them. */
export interface InboundMsg { channelName: string; user: string; text: string; subtype?: string; bot_id?: string; }

export interface SlackPort {
  start(): Promise<void>;
  post(channelName: string, text: string): Promise<string>;
  update(channelName: string, ts: string, text: string): Promise<void>;
  onMessage(cb: (m: InboundMsg) => void): void;
}

/** Split for Slack's message limit, preferring the last newline within each window. */
export function chunkText(text: string, max = 3900): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    const nl = window.lastIndexOf("\n");
    const cutAt = nl > 0 ? nl : max;
    out.push(rest.slice(0, cutAt));
    rest = rest.slice(nl > 0 ? cutAt + 1 : cutAt);
  }
  out.push(rest);
  return out;
}

/** Bridge only plain, non-bot, non-edited messages from allowlisted users. Empty allowlist = deny all. */
export function shouldBridge(
  ev: { subtype?: string; bot_id?: string; user?: string; text?: string }, allowUsers: string[],
): boolean {
  if (ev.bot_id || ev.subtype) return false;
  if (!ev.user || !allowUsers.includes(ev.user)) return false;
  return typeof ev.text === "string" && ev.text.length > 0;
}

/**
 * Thin bolt wrapper (untested; validated by manual smoke). Socket Mode = outbound WSS only — the
 * Mac needs no public IP. Channel name↔id resolved once at start from conversations the bot is in.
 */
export function makeBoltSlack(botToken: string, appToken: string): SlackPort {
  // Lazy import keeps @slack/bolt out of every non-gateway code path.
  let app: any;
  const idByName = new Map<string, string>();
  const nameById = new Map<string, string>();
  const cbs: Array<(m: InboundMsg) => void> = [];
  const idOf = (name: string): string => {
    const id = idByName.get(name);
    if (!id) throw new Error(`gateway not a member of #${name} (invite the bot and restart)`);
    return id;
  };
  return {
    async start() {
      const { App } = await import("@slack/bolt");
      app = new App({ token: botToken, appToken, socketMode: true });
      app.event("message", async ({ event }: { event: any }) => {
        const name = nameById.get(event.channel);
        if (!name) return;
        for (const cb of cbs) cb({ channelName: name, user: event.user ?? "", text: event.text ?? "", subtype: event.subtype, bot_id: event.bot_id });
      });
      await app.start();
      let cursor: string | undefined;
      do {
        const r = await app.client.conversations.list({ types: "public_channel,private_channel", limit: 200, cursor });
        for (const c of r.channels ?? []) if (c.is_member) { idByName.set(c.name, c.id); nameById.set(c.id, c.name); }
        cursor = r.response_metadata?.next_cursor || undefined;
      } while (cursor);
    },
    async post(channelName, text) {
      const r = await app.client.chat.postMessage({ channel: idOf(channelName), text });
      return r.ts as string;
    },
    async update(channelName, ts, text) {
      await app.client.chat.update({ channel: idOf(channelName), ts, text });
    },
    onMessage(cb) { cbs.push(cb); },
  };
}
```

Note: `shouldBridge` is applied by the wiring (Task 9), not inside the adapter — the adapter forwards raw events; policy stays testable.

- [ ] **Step 5: Run tests to verify they pass**

Run: `bun test test/gateway/slack.test.ts`
Expected: PASS (4 tests).
Also run: `bun test` — full suite still green (bolt install must not break anything).

- [ ] **Step 6: Commit**

```bash
git add package.json bun.lock src/gateway/slack.ts test/gateway/slack.test.ts
git commit -m "feat(gateway): Slack port — chunking/filter helpers + bolt Socket Mode adapter"
```

---

### Task 8: Persisted gateway state

**Files:**
- Create: `src/gateway/state.ts`
- Test: `test/gateway/state.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:

```ts
interface SessionBinding {
  channel: string;          // slack channel name
  transcriptPath: string;
  offset: number;           // tail byte offset
  toolLines: string[];      // current turn's tool one-liners
  toolMsgTs: string | null; // slack ts of the updating per-turn tool message
}
interface GatewayState { bindings: Record<string, SessionBinding>; }   // key: CC session_id
parseState(raw: string | null): GatewayState                            // corrupt/missing → fresh
serializeState(s: GatewayState): string
```

- [ ] **Step 1: Write the failing test**

```ts
// test/gateway/state.test.ts
import { test, expect } from "bun:test";
import { parseState, serializeState, type GatewayState } from "../../src/gateway/state.ts";

test("round-trips a state", () => {
  const s: GatewayState = { bindings: { s1: { channel: "cc-x", transcriptPath: "/t.jsonl", offset: 42, toolLines: ["⚡ Bash: x"], toolMsgTs: "123.45" } } };
  expect(parseState(serializeState(s))).toEqual(s);
});

test("missing or corrupt raw → fresh empty state", () => {
  expect(parseState(null)).toEqual({ bindings: {} });
  expect(parseState("{oops")).toEqual({ bindings: {} });
  expect(parseState('{"bindings": "not an object"}')).toEqual({ bindings: {} });
});

test("bindings with missing fields are dropped rather than half-loaded", () => {
  expect(parseState('{"bindings":{"s1":{"channel":"c"}}}')).toEqual({ bindings: {} });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/gateway/state.test.ts`
Expected: FAIL — cannot resolve `../../src/gateway/state.ts`.

- [ ] **Step 3: Write the implementation**

```ts
// src/gateway/state.ts
import { z } from "zod";

const Binding = z.object({
  channel: z.string(),
  transcriptPath: z.string(),
  offset: z.number().int().nonnegative(),
  toolLines: z.array(z.string()),
  toolMsgTs: z.string().nullable(),
});
export type SessionBinding = z.infer<typeof Binding>;
export interface GatewayState { bindings: Record<string, SessionBinding>; }

/** Corrupt state must never brick the gateway — transcripts are the source of truth anyway. */
export function parseState(raw: string | null): GatewayState {
  if (!raw) return { bindings: {} };
  let j: unknown;
  try { j = JSON.parse(raw); } catch { return { bindings: {} }; }
  const p = z.object({ bindings: z.record(Binding) }).safeParse(j);
  if (p.success) return { bindings: p.data.bindings };
  // salvage per-binding: keep the valid ones, drop the rest
  const rawB = (j as any)?.bindings;
  const bindings: Record<string, SessionBinding> = {};
  if (rawB && typeof rawB === "object" && !Array.isArray(rawB))
    for (const [k, v] of Object.entries(rawB)) {
      const b = Binding.safeParse(v);
      if (b.success) bindings[k] = b.data;
    }
  return { bindings };
}

export function serializeState(s: GatewayState): string {
  return JSON.stringify(s, null, 2);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test test/gateway/state.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add src/gateway/state.ts test/gateway/state.test.ts
git commit -m "feat(gateway): persisted session-binding state (corruption-safe)"
```

---

### Task 9: Gateway wiring + integration test

**Files:**
- Create: `src/gateway/index.ts`
- Test: `test/gateway/gateway.test.ts`

**Interfaces:**
- Consumes: everything above — exact names: `parseGatewayConfig`, `routeForChannel`, `channelForCwd` (Task 1); `readNew` (Task 2); `renderLine` (Task 3); `buildHookApp`, `HookEvent` (Task 4); `makeSquadClient`, `SquadClient` (Task 5); `tmuxRun`, `sessionExists`, `spawnClaudeSession`, `capturePane`, `waitForPrompt` (Task 6); `SlackPort`, `InboundMsg`, `chunkText`, `shouldBridge`, `makeBoltSlack` (Task 7); `parseState`, `serializeState`, `GatewayState` (Task 8).
- Produces:

```ts
interface GatewayDeps {
  cfg: GatewayConfig;
  slack: SlackPort;
  squad: SquadClient;
  run: Run;
  loadStateRaw(): string | null;
  saveStateRaw(raw: string): void;
  sleep(ms: number): Promise<void>;
  pollMs: number;            // production 1000
  promptTimeoutMs: number;   // production 15000
}
createGateway(deps: GatewayDeps): {
  hookApp: (req: Request) => Promise<Response>;   // serve with Bun.serve in main
  handleInbound(m: InboundMsg): Promise<void>;
  pumpAll(): Promise<void>;                        // one tail-render-post pass over all bindings
  start(): Promise<void>;                          // slack.start + onMessage wiring + poll timer
  stop(): void;
}
gatewayMain(): Promise<void>                       // production bootstrap; dynamic-imported by cli (Task 10)
```

Wiring rules (each is asserted by a test below):
- Hook `SessionStart` with a mapped `cwd` + `transcript_path` → create binding; **offset starts at current file size** (never replay history). Re-registering a known session keeps its offset. Unmapped cwd → ignored.
- Hook `Stop` → immediate `pump` of that session; then reset `toolLines`/`toolMsgTs` (next turn gets a fresh tool message).
- Hook `Notification` on a bound session → post `🔔 ${message}` + last 30 lines of `capturePane` in a code fence.
- `pump`: `readNew` → `renderLine` each → `text` actions posted via `chunkText`; `tool` actions appended to `toolLines`, posted once then `update`d in place. **Post first, advance the offset last:** a Slack failure leaves the offset (and a restored tool-batch snapshot) untouched so the batch is retried next pump — duplicate beats dropped. `pumpAll` isolates per-binding failures. State saved after every successful pump/change.
- Inbound: `shouldBridge` gate (full event incl. `subtype`/`bot_id`) → `routeForChannel` → if the room has no seated live pane: **no tmux session → spawn + `waitForPrompt` + `joinPane` as `<room>-agent`; tmux session exists but unregistered → ADOPT its pane (`resolvePane` + `joinPane`), never `kill-session`**; then `ensureSeat` + `send`. Spawn failure or prompt timeout → `slack.post` a `⚠️` line instead of throwing.

- [ ] **Step 1: Write the failing integration test** (real squad `buildApp` in-process, fake Slack/Run/fs, temp transcript)

```ts
// test/gateway/gateway.test.ts
import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb } from "../helpers.ts";
import { buildApp } from "../../src/http.ts";
import { makeSquadClient } from "../../src/gateway/squadClient.ts";
import { parseGatewayConfig } from "../../src/gateway/config.ts";
import { createGateway } from "../../src/gateway/index.ts";
import type { Run } from "../../src/pty.ts";
import type { InboundMsg, SlackPort } from "../../src/gateway/slack.ts";

function fakeSlack() {
  const posts: Array<{ channel: string; text: string }> = [];
  const updates: Array<{ channel: string; ts: string; text: string }> = [];
  let n = 0;
  const port: SlackPort = {
    async start() {},
    async post(channel, text) { posts.push({ channel, text }); return String(++n); },
    async update(channel, ts, text) { updates.push({ channel, ts, text }); },
    onMessage() {},
  };
  return { port, posts, updates };
}

function harness(opts: { tmuxHasSession?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gw-int-"));
  const transcript = join(dir, "t.jsonl");
  writeFileSync(transcript, "");
  const db = freshDb();
  const app = buildApp({ db, cfg: { inboxPeek: 20 }, now: () => 1 });
  const squad = makeSquadClient("http://x", "yoo", (req) => app(req));
  const slack = fakeSlack();
  const tmuxCalls: string[][] = [];
  const run: Run = (args) => {
    tmuxCalls.push(args);
    if (args[0] === "has-session") return { stdout: "", exitCode: opts.tmuxHasSession ? 0 : 1 };
    if (args[0] === "new-session") return { stdout: "", exitCode: 0 };
    // improbable pane id: squad's deliverRoom (inside buildApp msg.send) runs a REAL tmux
    // liveness probe against it — a low id like %9 could hit a genuine pane on a dev machine.
    if (args[0] === "list-panes") return { stdout: "%99999\n", exitCode: 0 };
    if (args[0] === "capture-pane") return { stdout: "welcome\n❯ \n", exitCode: 0 };
    return { stdout: "", exitCode: 1 };
  };
  const cfg = parseGatewayConfig(JSON.stringify({
    allowUsers: ["U1"],
    channels: { "cc-proj": { room: "proj", workdir: "/w/proj" } },
  }), "/Users/u");
  let stateRaw: string | null = null;
  const gw = createGateway({
    cfg, slack: slack.port, squad, run,
    loadStateRaw: () => stateRaw, saveStateRaw: (r) => { stateRaw = r; },
    sleep: async () => {}, pollMs: 1000, promptTimeoutMs: 1000,
  });
  const hook = (body: unknown) => gw.hookApp(new Request("http://x/hook", { method: "POST", body: JSON.stringify(body) }));
  return { gw, hook, transcript, slack, app, tmuxCalls, getState: () => stateRaw };
}

const inbound = (text: string, user = "U1", channelName = "cc-proj"): InboundMsg =>
  ({ channelName, user, text });

test("inbound Slack message spawns tmux+claude, seats it in squad, and delivers the text", async () => {
  const { gw, app, tmuxCalls } = harness();
  await gw.handleInbound(inbound("run the tests"));
  // spawned detached in the mapped workdir
  expect(tmuxCalls[tmuxCalls.findIndex((c) => c[0] === "new-session")]!)
    .toEqual(["new-session", "-d", "-s", "proj", "-c", "/w/proj", "claude"]);
  // squad has the pane member and the message from yoo
  const members = (await (await app(new Request("http://x/groups/proj/members"))).json()) as any[];
  expect(members.find((m: any) => m.agentId === "proj-agent")?.pane).toBe("%99999");
  const msgs = (await (await app(new Request("http://x/groups/proj/messages?since=0"))).json()) as any[];
  expect(msgs.map((m: any) => [m.senderId, m.content.text])).toEqual([["yoo", "run the tests"]]);
});

test("inbound from non-allowlisted user, unmapped channel, or message subtype is dropped", async () => {
  const { gw, app } = harness();
  await gw.handleInbound(inbound("hi", "U_EVIL"));
  await gw.handleInbound(inbound("hi", "U1", "random-channel"));
  await gw.handleInbound({ ...inbound("hi"), subtype: "message_changed" }); // edit events must not re-inject
  await gw.handleInbound({ ...inbound("hi"), bot_id: "B1" });
  const r = await app(new Request("http://x/groups/proj/messages?since=0"));
  expect(r.status).toBe(404); // room never created
});

test("existing unregistered tmux session is adopted — no new-session, no kill-session", async () => {
  const { gw, app, tmuxCalls } = harness({ tmuxHasSession: true });
  await gw.handleInbound(inbound("hello"));
  expect(tmuxCalls.some((c) => c[0] === "new-session")).toBe(false);
  expect(tmuxCalls.some((c) => c[0] === "kill-session")).toBe(false);
  const members = (await (await app(new Request("http://x/groups/proj/members"))).json()) as any[];
  expect(members.find((m: any) => m.agentId === "proj-agent")?.pane).toBe("%99999");
  const msgs = (await (await app(new Request("http://x/groups/proj/messages?since=0"))).json()) as any[];
  expect(msgs.map((m: any) => m.content.text)).toEqual(["hello"]);
});

test("SessionStart binds at EOF; appended turns are mirrored on pump; Stop resets the tool batch", async () => {
  const { gw, hook, transcript, slack } = harness();
  writeFileSync(transcript, `{"type":"assistant","message":{"content":[{"type":"text","text":"OLD HISTORY"}]}}\n`);
  await hook({ hook_event_name: "SessionStart", session_id: "s1", transcript_path: transcript, cwd: "/w/proj" });
  await gw.pumpAll();
  expect(slack.posts).toEqual([]); // history not replayed
  appendFileSync(transcript,
    `{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"description":"Run tests"}}]}}\n` +
    `{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"/w/proj/a.ts"}}]}}\n` +
    `{"type":"assistant","message":{"content":[{"type":"text","text":"All green."}]}}\n`);
  await gw.pumpAll();
  // one tool message posted then updated in place, then the text
  expect(slack.posts.map((p) => p.text)).toEqual(["⚡ Bash: Run tests", "All green."]);
  expect(slack.updates.map((u) => u.text)).toEqual(["⚡ Bash: Run tests\n⚡ Edit: /w/proj/a.ts"]);
  await hook({ hook_event_name: "Stop", session_id: "s1" });
  appendFileSync(transcript, `{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read","input":{"file_path":"/x"}}]}}\n`);
  await gw.pumpAll();
  expect(slack.posts.map((p) => p.text)).toEqual(["⚡ Bash: Run tests", "All green.", "⚡ Read: /x"]); // fresh batch
});

test("SessionStart with unmapped cwd is ignored", async () => {
  const { gw, hook, transcript, slack } = harness();
  await hook({ hook_event_name: "SessionStart", session_id: "sX", transcript_path: transcript, cwd: "/elsewhere" });
  appendFileSync(transcript, `{"type":"assistant","message":{"content":[{"type":"text","text":"invisible"}]}}\n`);
  await gw.pumpAll();
  expect(slack.posts).toEqual([]);
});

test("Notification posts 🔔 + pane snapshot", async () => {
  const { gw, hook, transcript, slack } = harness({ tmuxHasSession: true });
  await hook({ hook_event_name: "SessionStart", session_id: "s1", transcript_path: transcript, cwd: "/w/proj" });
  await hook({ hook_event_name: "Notification", session_id: "s1", message: "Claude needs your permission to use Bash" });
  expect(slack.posts.length).toBe(1);
  expect(slack.posts[0]!.text).toContain("🔔 Claude needs your permission to use Bash");
  expect(slack.posts[0]!.text).toContain("```");
  expect(slack.posts[0]!.text).toContain("❯");
});

test("Slack failure does not advance the offset — the turn is retried on the next pump", async () => {
  const { gw, hook, transcript, slack } = harness();
  await hook({ hook_event_name: "SessionStart", session_id: "s1", transcript_path: transcript, cwd: "/w/proj" });
  appendFileSync(transcript, `{"type":"assistant","message":{"content":[{"type":"text","text":"retry me"}]}}\n`);
  const realPost = slack.port.post.bind(slack.port);
  let failOnce = true;
  slack.port.post = async (c, t) => { if (failOnce) { failOnce = false; throw new Error("ratelimited"); } return realPost(c, t); };
  await gw.pumpAll();                                    // failure is swallowed per-binding
  expect(slack.posts).toEqual([]);
  await gw.pumpAll();                                    // offset untouched → re-read and posted
  expect(slack.posts.map((p) => p.text)).toEqual(["retry me"]);
});

test("failed Stop pump keeps the tool batch — the retry updates the same ⚡ message, no fragmenting", async () => {
  const { gw, hook, transcript, slack } = harness();
  await hook({ hook_event_name: "SessionStart", session_id: "s1", transcript_path: transcript, cwd: "/w/proj" });
  appendFileSync(transcript, `{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"description":"Run tests"}}]}}\n`);
  await gw.pumpAll(); // ⚡ message posted, toolMsgTs set
  appendFileSync(transcript, `{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"/w/proj/a.ts"}}]}}\n`);
  const realUpdate = slack.port.update.bind(slack.port);
  let failOnce = true;
  slack.port.update = async (c, ts, t) => { if (failOnce) { failOnce = false; throw new Error("blip"); } return realUpdate(c, ts, t); };
  await hook({ hook_event_name: "Stop", session_id: "s1" }); // pump fails mid-flush; batch must survive
  await gw.pumpAll();                                        // retry
  expect(slack.posts.map((p) => p.text)).toEqual(["⚡ Bash: Run tests"]); // still ONE tool message
  expect(slack.updates.map((u) => u.text)).toEqual(["⚡ Bash: Run tests\n⚡ Edit: /w/proj/a.ts"]);
});

test("state survives restart: offset persists so nothing is replayed", async () => {
  const h = harness();
  await h.hook({ hook_event_name: "SessionStart", session_id: "s1", transcript_path: h.transcript, cwd: "/w/proj" });
  appendFileSync(h.transcript, `{"type":"assistant","message":{"content":[{"type":"text","text":"turn one"}]}}\n`);
  await h.gw.pumpAll();
  expect(h.slack.posts.map((p) => p.text)).toEqual(["turn one"]);
  // "restart": new gateway over the same persisted state raw
  const db2 = freshDb();
  const app2 = buildApp({ db: db2, cfg: { inboxPeek: 20 }, now: () => 1 });
  const slack2 = fakeSlack();
  const gw2 = createGateway({
    cfg: parseGatewayConfig(JSON.stringify({ allowUsers: ["U1"], channels: { "cc-proj": { room: "proj", workdir: "/w/proj" } } }), "/Users/u"),
    slack: slack2.port, squad: makeSquadClient("http://x", "yoo", (r) => app2(r)),
    run: () => ({ stdout: "", exitCode: 1 }),
    loadStateRaw: () => h.getState(), saveStateRaw: () => {},
    sleep: async () => {}, pollMs: 1000, promptTimeoutMs: 1000,
  });
  await gw2.pumpAll();
  expect(slack2.posts).toEqual([]); // already-mirrored turn not repeated
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/gateway/gateway.test.ts`
Expected: FAIL — cannot resolve `../../src/gateway/index.ts`.

- [ ] **Step 3: Write the implementation**

```ts
// src/gateway/index.ts
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { ensureServer, homeFrom } from "../serverLifecycle.ts";
import type { Run } from "../pty.ts";
import type { GatewayConfig } from "./types.ts";
import { channelForCwd, parseGatewayConfig, routeForChannel } from "./config.ts";
import { readNew } from "./tail.ts";
import { renderLine } from "./render.ts";
import { buildHookApp, type HookEvent } from "./hookServer.ts";
import { makeSquadClient, type SquadClient } from "./squadClient.ts";
import { capturePane, resolvePane, sessionExists, spawnClaudeSession, tmuxRun, waitForPrompt } from "./spawn.ts";
import { chunkText, makeBoltSlack, shouldBridge, type InboundMsg, type SlackPort } from "./slack.ts";
import { parseState, serializeState, type GatewayState } from "./state.ts";

export interface GatewayDeps {
  cfg: GatewayConfig;
  slack: SlackPort;
  squad: SquadClient;
  run: Run;
  loadStateRaw(): string | null;
  saveStateRaw(raw: string): void;
  sleep(ms: number): Promise<void>;
  pollMs: number;
  promptTimeoutMs: number;
}

export function createGateway(deps: GatewayDeps) {
  const { cfg, slack, squad, run } = deps;
  const state: GatewayState = parseState(deps.loadStateRaw());
  const save = () => deps.saveStateRaw(serializeState(state));
  let timer: ReturnType<typeof setInterval> | null = null;

  async function pump(sessionId: string): Promise<void> {
    const b = state.bindings[sessionId];
    if (!b) return;
    let r;
    try { r = await readNew(b.transcriptPath, b.offset); } catch { return; } // transcript gone — keep binding, retry later
    if (r.offset === b.offset && r.lines.length === 0) return;
    // Post FIRST, advance the offset LAST. A mid-batch Slack failure (rate limit, WSS blip) leaves
    // the offset where it was, so the next pump re-reads and re-posts the batch — a duplicated
    // message beats a silently dropped one in a mirror. Batch state snapshot restores the per-turn
    // tool message so the retry doesn't double-append lines.
    const snapshot = { toolLines: [...b.toolLines], toolMsgTs: b.toolMsgTs };
    try {
      for (const line of r.lines) {
        for (const a of renderLine(line)) {
          if (a.type === "text") {
            for (const c of chunkText(a.text)) await slack.post(b.channel, c);
            b.toolLines = []; b.toolMsgTs = null; // prose ends the current tool batch
          } else {
            b.toolLines.push(a.line);
            let body = b.toolLines.join("\n");
            if (body.length > 3900) { b.toolLines = [a.line]; b.toolMsgTs = null; body = a.line; } // roll over at Slack's limit
            if (b.toolMsgTs === null) b.toolMsgTs = await slack.post(b.channel, body);
            else await slack.update(b.channel, b.toolMsgTs, body);
          }
        }
      }
    } catch (err) {
      b.toolLines = snapshot.toolLines; b.toolMsgTs = snapshot.toolMsgTs; // offset untouched → retried
      throw err;
    }
    b.offset = r.offset;
    save();
  }

  async function pumpAll(): Promise<void> {
    for (const id of Object.keys(state.bindings)) {
      try { await pump(id); } catch { /* one session's Slack failure must not starve the others */ }
    }
  }

  // Awaited by buildHookApp — deterministic ordering (a Stop's pump completes before the hook
  // response); the hook shim's curl --max-time bounds real-session wait. Errors are best-effort.
  async function onHook(e: HookEvent): Promise<void> {
    try {
      if (e.hook_event_name === "SessionStart" && e.transcript_path && e.cwd) {
        const channel = channelForCwd(cfg, e.cwd);
        if (!channel) return;
        if (!state.bindings[e.session_id]) {
          let size = 0;
          try { size = statSync(e.transcript_path).size; } catch { /* not written yet */ }
          state.bindings[e.session_id] = { channel, transcriptPath: e.transcript_path, offset: size, toolLines: [], toolMsgTs: null };
          save();
        }
      } else if (e.hook_event_name === "Stop") {
        // Reset the batch ONLY on success: a failed pump restored its pre-attempt snapshot so the
        // retry can `update` the same ⚡ message — wiping here would fragment the turn into two.
        try {
          await pump(e.session_id);
          const b = state.bindings[e.session_id];
          if (b) { b.toolLines = []; b.toolMsgTs = null; save(); }
        } catch { /* offset unadvanced — next pumpAll retries the flush */ }
      } else if (e.hook_event_name === "Notification") {
        const b = state.bindings[e.session_id];
        if (!b) return;
        const room = routeForChannel(cfg, b.channel)?.room ?? "";
        const snap = capturePane(run, room).split("\n").slice(-30).join("\n").trim().slice(-3000); // stay under Slack's limit
        await slack.post(b.channel, `🔔 ${e.message ?? "session needs attention"}\n\`\`\`\n${snap}\n\`\`\``);
      }
    } catch { /* mirroring is best-effort */ }
  }

  async function handleInbound(m: InboundMsg): Promise<void> {
    if (!shouldBridge(m, cfg.allowUsers)) return; // whole event — subtype/bot_id filtering is live here
    const route = routeForChannel(cfg, m.channelName);
    if (!route) return;
    try {
      const tmuxUp = sessionExists(run, route.room);
      const seated = tmuxUp && (await squad.hasPaneMember(route.room));
      if (!seated) {
        // Session gone → spawn fresh (a stale-online squad row is fixed by the pane upsert).
        // Session present but unregistered (manual start, daemon restart, dead-pane remnant) →
        // ADOPT its pane. Never `kill-session` — the name may be a session the user started.
        const pane = tmuxUp ? resolvePane(run, route.room) : spawnClaudeSession(run, route.room, route.workdir);
        if (!tmuxUp && !(await waitForPrompt(run, route.room, deps.promptTimeoutMs, deps.sleep)))
          throw new Error(`claude in ${route.room} never reached its prompt`);
        await squad.joinPane(route.room, `${route.room}-agent`, pane, null);
      }
      await squad.ensureSeat(route.room);
      await squad.send(route.room, m.text);
    } catch (err) {
      // the fallback post can itself fail (bot not in channel, Slack outage) — nothing left to tell
      try { await slack.post(m.channelName, `⚠️ delivery failed: ${String((err as Error).message)}`); } catch { /* swallowed */ }
    }
  }

  return {
    hookApp: buildHookApp(onHook),
    handleInbound,
    pumpAll,
    async start() {
      slack.onMessage((m) => { void handleInbound(m); });
      await slack.start();
      timer = setInterval(() => { void pumpAll(); }, deps.pollMs);
      timer.unref?.();
    },
    stop() { if (timer) clearInterval(timer); },
  };
}

// ---- production bootstrap ----
// Exported so cli/squad.ts can run it via dynamic import — same pattern as `squad serve` importing
// boot() — which also makes `squad gateway serve` work from the COMPILED binary (bun build --compile
// bundles literal dynamic imports; an exec-by-source-path would break under /$bunfs).
export async function gatewayMain(): Promise<void> {
  const home = process.env.SQUAD_HOME ?? `${process.env.HOME ?? homedir()}/.squad`;
  mkdirSync(home, { recursive: true });
  const cfgPath = `${home}/slack-gateway.json`;
  const statePath = `${home}/slack-gateway-state.json`;
  const cfg = parseGatewayConfig(existsSync(cfgPath) ? readFileSync(cfgPath, "utf8") : null, process.env.HOME ?? homedir());
  const bot = process.env.SLACK_BOT_TOKEN, app = process.env.SLACK_APP_TOKEN;
  if (!bot || !app) { console.error("slack-gateway: SLACK_BOT_TOKEN and SLACK_APP_TOKEN are required"); process.exit(1); }
  if (Object.keys(cfg.channels).length === 0) console.error(`slack-gateway: no channels mapped in ${cfgPath} — idling`);

  // Auto-start the squad bus like every squad CLI invocation does (serverLifecycle is client-side
  // plumbing, not server internals). Falls back to cfg.squadUrl if the bus can't come up — inbound
  // sends then surface as ⚠️ replies until it does.
  let squadUrl = cfg.squadUrl;
  try {
    squadUrl = await ensureServer(homeFrom(process.env), {
      probe: async (port) => { try { return (await fetch(`http://127.0.0.1:${port}/health`)).ok; } catch { return false; } },
      start: () => {
        const compiled = import.meta.path.startsWith("/$bunfs");
        const cmd = compiled ? [process.execPath, "serve"] : ["bun", new URL("../index.ts", import.meta.url).pathname];
        Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore", stdin: "ignore" }).unref();
      },
      waitMs: 5000, sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    });
  } catch (e) { console.error(`slack-gateway: squad bus not reachable (${String((e as Error).message)})`); }

  const gw = createGateway({
    cfg,
    slack: makeBoltSlack(bot, app),
    squad: makeSquadClient(squadUrl, cfg.member),
    run: tmuxRun,
    loadStateRaw: () => (existsSync(statePath) ? readFileSync(statePath, "utf8") : null),
    saveStateRaw: (raw) => writeFileSync(statePath, raw),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    pollMs: 1000,
    promptTimeoutMs: 15_000,
  });
  Bun.serve({ hostname: "127.0.0.1", port: cfg.port, fetch: gw.hookApp, idleTimeout: 0 });
  await gw.start();
  console.log(`slack-gateway: hooks on 127.0.0.1:${cfg.port}, squad at ${cfg.squadUrl}, ${Object.keys(cfg.channels).length} channel(s)`);
}

if (import.meta.main) await gatewayMain();
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test test/gateway/gateway.test.ts`
Expected: PASS (9 tests).
Then run: `bun test` — whole suite green.

- [ ] **Step 5: Commit**

```bash
git add src/gateway/index.ts test/gateway/gateway.test.ts
git commit -m "feat(gateway): wire slack↔squad↔transcript full-duplex gateway"
```

---

### Task 10: `squad gateway serve` subcommand + hooks + docs

**Files:**
- Modify: `cli/squad.ts` (wrapper intercept for `gateway serve` in the `import.meta.main` block, exactly like `serve`; usage stub in `main`)
- Create: `hooks/gateway-post.sh`
- Create: `docs/usage-gateway.md`
- Test: `test/cli.test.ts` (append one test)

**Interfaces:**
- Consumes: `gatewayMain` from `src/gateway/index.ts` (Task 9) via dynamic import.
- Produces: `squad gateway serve` runs the gateway daemon in-process — from BOTH the dev `bun` shim and the compiled `bin/squad-*` binary (`bun build --compile` bundles literal dynamic imports; the existing `serve` verb uses this exact pattern, whereas exec-by-source-path would break under `/$bunfs`). `main(["gateway", …])` itself only ever returns the usage line — the real dispatch happens in the wrapper before `main` is called, mirroring `serve`.

- [ ] **Step 1: Write the failing test** (append to `test/cli.test.ts`)

```ts
test("gateway noun in main is a usage stub (serve is dispatched by the binary wrapper, like `serve`)", async () => {
  const { run } = harness();
  for (const argv of [["gateway"], ["gateway", "wat"], ["gateway", "serve"]]) {
    const r = await run(argv);
    expect(r.code).toBe(1);
    expect(r.out).toContain("usage: squad gateway serve");
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/cli.test.ts`
Expected: the new test FAILS (unknown noun falls through to squad's generic error); existing tests PASS.

- [ ] **Step 3: Implement the subcommand**

In `cli/squad.ts`, two edits.

(a) Inside `main`, after the `goose` noun block, add the stub (reached only when `main` is driven directly, e.g. by tests or `--as` scripting — the wrapper intercepts first in real use):

```ts
  // squad gateway serve — slack-gateway daemon. Dispatched in the import.meta.main wrapper (same
  // pattern as `serve`, so it works from the compiled binary); main only knows the usage line.
  if (noun === "gateway") return { code: 1, out: "usage: squad gateway serve" };
```

(b) In the `import.meta.main` block, extend the top dispatch:

```ts
if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv[0] === "serve") {
    const { boot } = await import("../src/index.ts");
    const { loadConfig } = await import("../src/config.ts");
    await boot(loadConfig());
  } else if (argv[0] === "gateway" && argv[1] === "serve") {
    // slack-gateway daemon: separate process from the bus by design (spec: two processes).
    const { gatewayMain } = await import("../src/gateway/index.ts");
    await gatewayMain();
  } else {
```

(the existing `else` branch — `ensureServer` + `main` + exec handoff — is unchanged).

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test test/cli.test.ts`
Expected: PASS including the new test.
Then run: `sh scripts/build-bin.sh && ./bin/squad-$(uname -s | tr A-Z a-z)-* gateway serve` (missing-token path) — expected output: `slack-gateway: SLACK_BOT_TOKEN and SLACK_APP_TOKEN are required`, exit 1. This proves the compiled-binary dispatch works (the reviewer-flagged failure mode). Note: bundling `@slack/bolt` grows the binary; acceptable.

- [ ] **Step 5: Write the hook script**

```sh
# hooks/gateway-post.sh
#!/bin/sh
# CC hook shim: forward the hook's stdin JSON to the local slack-gateway. MUST be silent and
# near-instant whether or not the gateway is running — a hook must never slow or break a session.
curl -s --max-time 1 -X POST -H 'content-type: application/json' --data-binary @- \
  "http://127.0.0.1:${SLACK_GATEWAY_PORT:-4321}/hook" >/dev/null 2>&1 || true
```

Run: `chmod +x hooks/gateway-post.sh`

- [ ] **Step 6: Write the usage doc**

```markdown
<!-- docs/usage-gateway.md -->
# slack-gateway — usage

Full-duplex Slack ↔ Claude Code bridge. Design: `docs/superpowers/specs/2026-07-18-slack-gateway-design.md`.

## One-time setup

**1. Slack app** (api.slack.com/apps → create, from scratch):
- Enable **Socket Mode** (this is why no public IP is needed) → create an app-level token with
  scope `connections:write` → `SLACK_APP_TOKEN` (xapp-…).
- OAuth bot scopes: `chat:write`, `channels:history`, `channels:read` (add `groups:history`,
  `groups:read` for private channels) → install to workspace → `SLACK_BOT_TOKEN` (xoxb-…).
- Event Subscriptions → subscribe to bot event `message.channels` (and `message.groups` if private).
- Create the channels (e.g. `#cc-meta-harness`) and **/invite the bot** to each.

**2. Gateway config** — `~/.squad/slack-gateway.json`:
```json
{
  "allowUsers": ["U0XXXXXXX"],
  "channels": {
    "cc-meta-harness": { "room": "meta-harness", "workdir": "~/z2/meta-harness" }
  }
}
```
(`allowUsers`: your Slack member id — profile → three-dot menu → Copy member ID. Empty list = deny all.)

**3. Claude Code hooks** — merge into `~/.claude/settings.json` (`$SQUAD_REPO` = this repo's path):
```json
{
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "sh $SQUAD_REPO/hooks/gateway-post.sh" }] }],
    "Stop":         [{ "hooks": [{ "type": "command", "command": "sh $SQUAD_REPO/hooks/gateway-post.sh" }] }],
    "Notification": [{ "hooks": [{ "type": "command", "command": "sh $SQUAD_REPO/hooks/gateway-post.sh" }] }]
  }
}
```
The shim is a no-op when the gateway is down; only sessions whose cwd matches a mapped `workdir`
are bridged — every other CC session is ignored.

## Run

```bash
SLACK_BOT_TOKEN=xoxb-… SLACK_APP_TOKEN=xapp-… squad gateway serve
```
The squad bus auto-starts on first use as usual; the gateway is a separate process by design
(restarting it never drops the bus). The bus address is auto-discovered (`~/.squad/server.port`);
the config's `squadUrl` is only a fallback for when that discovery fails.

## Use

- Message a mapped channel → injected into that room's claude pane (spawned in tmux on demand:
  session name = room, running in the mapped workdir). `tmux attach -t <room>` for shared typing.
- Assistant prose is mirrored in full; tool calls appear as one updating `⚡` message per turn;
  `🔔` + a pane snapshot means the session is waiting on you — reply in the channel (`1`, `y`, or text).

## Smoke checklist (manual)

1. `squad gateway serve` → logs `hooks on 127.0.0.1:4321`.
2. `curl -s localhost:4321/health` → `{"ok":true}`.
3. Post "hello" in the mapped channel → tmux session appears (`tmux ls`), message lands in claude.
4. Claude's reply text shows up in the channel; tool use shows as an updating ⚡ message.
5. Trigger a permission prompt → 🔔 + snapshot arrives; reply `1` → session proceeds.
6. Kill and restart the gateway mid-session → no replayed messages, mirroring resumes.
```

- [ ] **Step 7: Run the full suite**

Run: `bun test`
Expected: all green.

- [ ] **Step 8: Commit**

```bash
git add cli/squad.ts test/cli.test.ts hooks/gateway-post.sh docs/usage-gateway.md
git commit -m "feat(gateway): squad gateway serve subcommand, hook shim, usage docs"
```

---

## Post-plan verification (manual, spec: Testing → "Manual smoke")

Follow `docs/usage-gateway.md` → Smoke checklist against the real workspace app. Two spec risks to confirm here (they are runtime-behavior questions, not unit-testable):
- **Dialog keystrokes:** reply `1` to a real permission dialog from Slack; if squad's line-injection doesn't land in the dialog, implement the spec's `!keys` escape hatch as a follow-up task.
- **Notification payloads:** verify the installed CC version's `Notification` hook fires for permission prompts and idle-waiting with a `message` field; adjust `hookServer.ts`'s schema if fields differ.
