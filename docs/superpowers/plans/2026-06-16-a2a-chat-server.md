# A2A Chat Server Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a single-host Bun server that gives Claude agents chat channels (rooms + DMs), where one master coordinates N slave agents the server spawns and resumes via `claude -p --resume`.

**Architecture:** One Bun process = HTTP API + SSE + `bun:sqlite` + spawn orchestrator. Bottom-up modules with one-way deps: `db → registry/channels/messages → router(pure)/auth → orchestrator(+spawnWorker)/sse → http → index`. A `claude`-driven `a2a` CLI and an `a2a-chat` skill sit on top. All tests use in-memory sqlite and a **fake `spawnWorker`** — no real `claude`, no network — safe on any host.

**Tech Stack:** TypeScript, Bun (`bun:sqlite`, `Bun.serve`, `bun test`, `Bun.spawn`), `zod` for validation.

**Reference spec:** `docs/superpowers/specs/2026-06-16-a2a-chat-server-design.md` — read it before starting. Section citations like `(spec §7.2)` point there.

---

## File Structure

Create everything under repo root `/home/yoo/tools/a2a`.

| File | Responsibility |
|---|---|
| `package.json`, `tsconfig.json` | Bun project + scripts (`start`, `dev`, `test`) |
| `src/config.ts` | `loadConfig(env)` → `Config`; all `A2A_*` env vars + defaults |
| `src/types.ts` | TS types + zod schemas: `Message`, `AgentCard`, request bodies; spawn-field validation |
| `src/db.ts` | `openDb(path)` → `Database`; pragmas (WAL, busy_timeout, foreign_keys); schema migration |
| `src/registry.ts` | agents CRUD; token mint/verify (sha256); `session_id` get/set; `spawn_disabled`; read `cursors`; `delivered` watermarks; canonical unread |
| `src/channels.ts` | rooms; atomic DM get-or-create; membership (+ cursor/delivered init); `recipients()`; atomic turn-budget gate |
| `src/messages.ts` | `appendMessage` (monotonic seq txn, idempotent on id); `getSince`; `inbox` |
| `src/router.ts` | **pure** `plan(recipients, warmSet, senderId)` → `{ pokes[], spawns[] }` |
| `src/auth.ts` | `resolveAuth(db, cfg, bearer)` → `{ tier:'admin'|'agent', agentId? } \| null` |
| `src/spawnWorker.ts` | `SpawnWorker` interface + `realSpawnWorker` (Bun.spawn `claude`); used via injection |
| `src/orchestrator.ts` | spawn queue, DB single-flight, wake-set snapshot, watermark commit-on-success, drain-on-exit, retry/backoff, per-agent fallback timers, `noteAgentActivity`, `enqueue` dedup |
| `src/sse.ts` | per-agent connection **set**; `subscribe`, `poke`, `warmAgents` |
| `src/http.ts` | `buildApp(deps)` → fetch handler; routes, auth tiers, zod, idempotency, budget-gate ordering, SSE route, drives `router` + side effects |
| `src/index.ts` | boot: config → db → claude probe → reconcile → start server+orchestrator; SIGTERM drain |
| `cli/a2a.ts` | the `a2a` CLI wrapping the HTTP API |
| `skill/a2a-chat/SKILL.md` | slave + master usage doc |
| `test/*.test.ts` | one test file per module + `e2e.test.ts` |
| `test/helpers.ts` | `freshDb()`, `FakeSpawnWorker`, `makeDeps()` |

### Locked shared interfaces (use these exact names/signatures everywhere)

```ts
// types.ts
export type Role = "agent" | "system";
export type Kind = "text" | "task" | "result" | "event";

export interface Message {
  id: string; channelId: string; seq: number; senderId: string; ts: number;
  role: Role; kind: Kind; content: unknown; inReplyTo: string | null; meta?: unknown;
}
export interface NewMessage {
  id: string; channelId: string; senderId: string;
  role: Role; kind: Kind; content: unknown; inReplyTo?: string | null; ts: number;
}
export interface SpawnConfig {
  mode: "resumable"; cwd: string; model?: string; systemPromptAppend?: string;
  allowedTools?: string[]; env?: Record<string, string>; wakePrompt?: string;
}
export interface AgentCard {
  id: string; name: string; description?: string;
  spawn: SpawnConfig; autoSpawn: boolean; capabilities?: string[];
}

// spawnWorker.ts
export interface SpawnInput {
  agentId: string; sessionId: string | null; uuid: string; // uuid used on first spawn
  prompt: string; cwd: string; env: Record<string, string>; model?: string;
  allowedTools?: string[]; systemPromptAppend?: string; timeoutMs: number; claudeBin: string;
  onStart?: (pid: number) => void; // called once the child pid is known (two-phase pid, spec §7.1)
}
export interface SpawnResult {
  exitCode: number; sessionId: string | null; pid: number | null;
  stdout: string; stderr: string; timedOut: boolean;
}
export interface SpawnWorker { run(input: SpawnInput): Promise<SpawnResult>; }

// channels.ts (owns RecipientInfo; router imports it from there)
export interface RecipientInfo { agentId: string; autoSpawn: boolean; spawnDisabled: boolean; }
// router.ts
export interface Plan { pokes: string[]; spawns: string[]; }
export function plan(recipients: RecipientInfo[], warmSet: Set<string>, senderId: string): Plan;

// auth.ts
export type Auth = { tier: "admin" } | { tier: "agent"; agentId: string };
```

---

## Task 0: Project scaffold

**Files:**
- Create: `package.json`, `tsconfig.json`, `src/config.ts`, `test/config.test.ts`

- [ ] **Step 1: Create `package.json`**

```json
{
  "name": "a2a-server",
  "module": "src/index.ts",
  "type": "module",
  "private": true,
  "scripts": {
    "start": "bun run src/index.ts",
    "dev": "bun --watch run src/index.ts",
    "test": "bun test"
  },
  "dependencies": { "zod": "^3.23.8" },
  "devDependencies": { "@types/bun": "latest" }
}
```

- [ ] **Step 2: Create `tsconfig.json`**

```json
{
  "compilerOptions": {
    "lib": ["ESNext"],
    "target": "ESNext",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "types": ["bun-types"],
    "strict": true,
    "skipLibCheck": true,
    "noUncheckedIndexedAccess": true,
    "allowImportingTsExtensions": true,
    "noEmit": true
  }
}
```

- [ ] **Step 3: Install deps**

Run: `bun install`
Expected: creates `bun.lockb` and `node_modules/`, exits 0.

- [ ] **Step 4: Write the failing test for config defaults**

Create `test/config.test.ts`:

```ts
import { test, expect } from "bun:test";
import { loadConfig } from "../src/config.ts";

test("loadConfig applies defaults when env is empty", () => {
  const c = loadConfig({});
  expect(c.port).toBe(4319);
  expect(c.dbPath).toBe("a2a.db");
  expect(c.maxConcurrentSlaves).toBe(4);
  expect(c.turnBudget).toBe(20);
  expect(c.adminToken).toBe(""); // empty until provisioned
  expect(c.claudeBin).toBe("claude");
});

test("loadConfig reads overrides and parses numbers/lists", () => {
  const c = loadConfig({
    A2A_PORT: "5000", A2A_ADMIN_TOKEN: "secret",
    A2A_MAX_CONCURRENT_SLAVES: "8", A2A_ALLOWED_TOOLS: "Read,Bash,Edit",
  });
  expect(c.port).toBe(5000);
  expect(c.adminToken).toBe("secret");
  expect(c.maxConcurrentSlaves).toBe(8);
  expect(c.allowedTools).toEqual(["Read", "Bash", "Edit"]);
});
```

- [ ] **Step 5: Run test to verify it fails**

Run: `bun test test/config.test.ts`
Expected: FAIL — cannot find module `../src/config.ts`.

- [ ] **Step 6: Implement `src/config.ts`**

```ts
export interface Config {
  bind: string; port: number; dbPath: string; adminToken: string;
  workdirRoot: string; maxConcurrentSlaves: number; turnBudget: number;
  pokeFallbackMs: number; spawnRetries: number; spawnTimeoutMs: number;
  drainGraceMs: number; inboxPeek: number; retentionDays: number;
  retainMin: number; claudeBin: string; allowedTools: string[]; envDenylist: string[];
}

function num(v: string | undefined, d: number): number {
  if (v === undefined || v === "") return d;
  const n = Number(v); return Number.isFinite(n) ? n : d;
}
function list(v: string | undefined, d: string[]): string[] {
  if (v === undefined || v === "") return d;
  return v.split(",").map((s) => s.trim()).filter(Boolean);
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  return {
    bind: env.A2A_BIND ?? "127.0.0.1",
    port: num(env.A2A_PORT, 4319),
    dbPath: env.A2A_DB_PATH ?? "a2a.db",
    adminToken: env.A2A_ADMIN_TOKEN ?? "",
    workdirRoot: env.A2A_WORKDIR_ROOT ?? process.cwd(),
    maxConcurrentSlaves: num(env.A2A_MAX_CONCURRENT_SLAVES, 4),
    turnBudget: num(env.A2A_TURN_BUDGET, 20),
    pokeFallbackMs: num(env.A2A_POKE_FALLBACK_MS, 30_000),
    spawnRetries: num(env.A2A_SPAWN_RETRIES, 2),
    spawnTimeoutMs: num(env.A2A_SPAWN_TIMEOUT_MS, 600_000),
    drainGraceMs: num(env.A2A_DRAIN_GRACE_MS, 30_000),
    inboxPeek: num(env.A2A_INBOX_PEEK, 20),
    retentionDays: num(env.A2A_RETENTION_DAYS, 0),
    retainMin: num(env.A2A_RETAIN_MIN, 100),
    claudeBin: env.A2A_CLAUDE_BIN ?? "claude",
    allowedTools: list(env.A2A_ALLOWED_TOOLS, ["Read", "Write", "Edit", "Bash", "Glob", "Grep"]),
    envDenylist: list(env.A2A_ENV_DENYLIST,
      ["LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", "PATH"]),
  };
}
```

- [ ] **Step 7: Run test to verify it passes**

Run: `bun test test/config.test.ts`
Expected: PASS (2 tests).

- [ ] **Step 8: Commit**

```bash
git add package.json tsconfig.json bun.lockb src/config.ts test/config.test.ts
git commit -m "feat: project scaffold + config loader"
```

---

## Task 1: Database open + schema

**Files:**
- Create: `src/db.ts`, `test/db.test.ts`

- [ ] **Step 1: Write the failing test**

Create `test/db.test.ts`:

```ts
import { test, expect } from "bun:test";
import { openDb } from "../src/db.ts";

test("openDb creates all tables and the partial unique index", () => {
  const db = openDb(":memory:");
  const tables = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name);
  for (const t of ["agents", "channels", "cursors", "delivered", "memberships", "messages", "spawn_runs"]) {
    expect(tables).toContain(t);
  }
  const idx = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name);
  expect(idx).toContain("sr_one_running");
  expect(idx).toContain("msg_chan_seq");
});

test("openDb enforces UNIQUE(channel_id, seq) on messages", () => {
  const db = openDb(":memory:");
  db.run("INSERT INTO channels (id, kind, next_seq, turn_budget, created_at) VALUES ('c', 'room', 1, 20, 0)");
  const ins = (id: string) => db.run(
    "INSERT INTO messages (id, channel_id, seq, sender_id, role, kind, content_json, in_reply_to, ts) " +
    "VALUES (?, 'c', 1, 's', 'agent', 'text', '{}', NULL, 0)", [id]);
  ins("m1");
  expect(() => ins("m2")).toThrow(); // same (channel_id, seq)
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/db.test.ts`
Expected: FAIL — cannot find module `../src/db.ts`.

- [ ] **Step 3: Implement `src/db.ts`**

```ts
import { Database } from "bun:sqlite";

export function openDb(path: string): Database {
  const db = new Database(path);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");
  migrate(db);
  return db;
}

function migrate(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY, name TEXT, description TEXT, card_json TEXT,
      session_id TEXT, token_hash TEXT,
      auto_spawn INTEGER NOT NULL DEFAULT 1,
      spawn_disabled INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS channels (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT,
      dm_key TEXT UNIQUE, next_seq INTEGER NOT NULL DEFAULT 1,
      turn_budget INTEGER NOT NULL, created_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS memberships (
      channel_id TEXT, agent_id TEXT, PRIMARY KEY (channel_id, agent_id)
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, seq INTEGER NOT NULL,
      sender_id TEXT NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL,
      content_json TEXT NOT NULL, in_reply_to TEXT, ts INTEGER NOT NULL,
      UNIQUE (channel_id, seq)
    );
    CREATE INDEX IF NOT EXISTS msg_chan_seq ON messages (channel_id, seq);
    CREATE TABLE IF NOT EXISTS cursors (
      channel_id TEXT, agent_id TEXT, last_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (channel_id, agent_id)
    );
    CREATE TABLE IF NOT EXISTS delivered (
      channel_id TEXT, agent_id TEXT, last_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (channel_id, agent_id)
    );
    CREATE TABLE IF NOT EXISTS spawn_runs (
      id TEXT PRIMARY KEY, agent_id TEXT, pid INTEGER, wake_set_json TEXT,
      started_at INTEGER, ended_at INTEGER, exit_code INTEGER, status TEXT, error TEXT
    );
    CREATE INDEX IF NOT EXISTS sr_agent ON spawn_runs (agent_id, status);
    CREATE UNIQUE INDEX IF NOT EXISTS sr_one_running ON spawn_runs (agent_id) WHERE status = 'running';
  `);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test test/db.test.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add src/db.ts test/db.test.ts
git commit -m "feat: sqlite schema + pragmas"
```

---

## Task 2: Types + zod validation (incl. spawn-field allowlist)

**Files:**
- Create: `src/types.ts`, `test/types.test.ts`

- [ ] **Step 1: Write the failing test**

Create `test/types.test.ts`:

```ts
import { test, expect } from "bun:test";
import { validateAgentCard, normalizeId, sendBodySchema } from "../src/types.ts";

const cfg = {
  workdirRoot: "/work", allowedTools: ["Read", "Bash"],
  envDenylist: ["LD_PRELOAD", "PATH"],
};

test("normalizeId lowercases and rejects bad chars", () => {
  expect(normalizeId("Master")).toBe("master");
  expect(() => normalizeId("a b")).toThrow();
  expect(() => normalizeId("")).toThrow();
});

test("validateAgentCard accepts a clean card", () => {
  const card = validateAgentCard({
    id: "Worker1", name: "W1",
    spawn: { mode: "resumable", cwd: "/work/w1", allowedTools: ["Read"] },
    autoSpawn: true,
  }, cfg);
  expect(card.id).toBe("worker1");          // normalized
  expect(card.spawn.cwd).toBe("/work/w1");
});

test("validateAgentCard rejects cwd outside workdirRoot", () => {
  expect(() => validateAgentCard(
    { id: "w", name: "W", spawn: { mode: "resumable", cwd: "/etc" }, autoSpawn: true }, cfg
  )).toThrow(/cwd/);
});

test("validateAgentCard rejects denylisted env keys and non-allowlisted tools", () => {
  expect(() => validateAgentCard(
    { id: "w", name: "W", spawn: { mode: "resumable", cwd: "/work/w", env: { LD_PRELOAD: "x" } }, autoSpawn: true }, cfg
  )).toThrow(/env/);
  expect(() => validateAgentCard(
    { id: "w", name: "W", spawn: { mode: "resumable", cwd: "/work/w", allowedTools: ["Danger"] }, autoSpawn: true }, cfg
  )).toThrow(/allowedTools/);
});

test("sendBodySchema requires id and text-or-content", () => {
  const ok = sendBodySchema.parse({ id: "u1", text: "hi" });
  expect(ok.id).toBe("u1");
  expect(() => sendBodySchema.parse({ text: "hi" })).toThrow();
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/types.test.ts`
Expected: FAIL — cannot find module `../src/types.ts`.

- [ ] **Step 3: Implement `src/types.ts`**

```ts
import { z } from "zod";

export type Role = "agent" | "system";
export type Kind = "text" | "task" | "result" | "event";

export interface Message {
  id: string; channelId: string; seq: number; senderId: string; ts: number;
  role: Role; kind: Kind; content: unknown; inReplyTo: string | null; meta?: unknown;
}
export interface NewMessage {
  id: string; channelId: string; senderId: string;
  role: Role; kind: Kind; content: unknown; inReplyTo?: string | null; ts: number;
}
export interface SpawnConfig {
  mode: "resumable"; cwd: string; model?: string; systemPromptAppend?: string;
  allowedTools?: string[]; env?: Record<string, string>; wakePrompt?: string;
}
export interface AgentCard {
  id: string; name: string; description?: string;
  spawn: SpawnConfig; autoSpawn: boolean; capabilities?: string[];
}

const ID_RE = /^[a-z0-9_-]+$/;
export function normalizeId(raw: string): string {
  const id = String(raw).toLowerCase();
  if (!ID_RE.test(id)) throw new Error(`invalid agent id: ${JSON.stringify(raw)}`);
  return id;
}

export interface ValidationCfg {
  workdirRoot: string; allowedTools: string[]; envDenylist: string[];
}

const CAP = 8000; // length cap for prompt strings

export function validateAgentCard(input: unknown, cfg: ValidationCfg): AgentCard {
  const schema = z.object({
    id: z.string(),
    name: z.string().min(1),
    description: z.string().max(2000).optional(),
    autoSpawn: z.boolean(),
    capabilities: z.array(z.string()).optional(),
    spawn: z.object({
      mode: z.literal("resumable"),
      cwd: z.string(),
      model: z.string().optional(),
      systemPromptAppend: z.string().max(CAP).optional(),
      wakePrompt: z.string().max(CAP).optional(),
      allowedTools: z.array(z.string()).optional(),
      env: z.record(z.string(), z.string().max(CAP)).optional(),
    }),
  });
  const c = schema.parse(input);
  const id = normalizeId(c.id);

  const root = cfg.workdirRoot.replace(/\/+$/, "");
  if (!c.spawn.cwd.startsWith("/") || !(c.spawn.cwd === root || c.spawn.cwd.startsWith(root + "/"))) {
    throw new Error(`spawn.cwd must be an absolute path under ${root}`);
  }
  if (c.spawn.env) {
    for (const k of Object.keys(c.spawn.env)) {
      if (cfg.envDenylist.includes(k) || k.startsWith("DYLD_") || k.startsWith("BUN_")) {
        throw new Error(`spawn.env key not allowed: ${k}`);
      }
    }
  }
  if (c.spawn.allowedTools) {
    for (const t of c.spawn.allowedTools) {
      if (!cfg.allowedTools.includes(t)) throw new Error(`allowedTools not permitted: ${t}`);
    }
  }
  return { ...c, id };
}

export const sendBodySchema = z.object({
  id: z.string().min(1),
  text: z.string().optional(),
  content: z.unknown().optional(),
  kind: z.enum(["text", "task", "result", "event"]).default("text"),
  inReplyTo: z.string().nullable().optional(),
}).refine((b) => b.text !== undefined || b.content !== undefined, {
  message: "either text or content is required",
});
export type SendBody = z.infer<typeof sendBodySchema>;

export const cursorBodySchema = z.object({
  channelId: z.string().min(1),
  lastSeq: z.number().int().nonnegative(),
});
export const createRoomSchema = z.object({
  name: z.string().min(1),
  members: z.array(z.string()).default([]),
});
export const dmBodySchema = z.object({ a: z.string().min(1), b: z.string().min(1) });
export const addMemberSchema = z.object({ agentId: z.string().min(1), backfill: z.boolean().default(false) });
export const budgetBodySchema = z.object({ channelId: z.string().min(1), turns: z.number().int().positive() });
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test test/types.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add src/types.ts test/types.test.ts
git commit -m "feat: types + zod validation with spawn-field allowlist"
```

---

## Task 3: Registry (agents, tokens, session ids, cursors, watermarks)

**Files:**
- Create: `src/registry.ts`, `test/registry.test.ts`
- Reference: `src/types.ts`, `src/db.ts`

- [ ] **Step 1: Write the failing test**

Create `test/registry.test.ts`:

```ts
import { test, expect } from "bun:test";
import { openDb } from "../src/db.ts";
import * as reg from "../src/registry.ts";

const cfg = { workdirRoot: "/work", allowedTools: ["Read"], envDenylist: ["PATH"] };
const card = (id: string, autoSpawn = true) => ({
  id, name: id, spawn: { mode: "resumable" as const, cwd: `/work/${id}` }, autoSpawn,
});

test("registerAgent stores a card and returns a verifiable token", () => {
  const db = openDb(":memory:");
  const { token } = reg.registerAgent(db, cfg, card("worker1"));
  expect(token).toBeTruthy();
  expect(reg.verifyToken(db, token)).toBe("worker1");
  expect(reg.verifyToken(db, "wrong")).toBeNull();
  const a = reg.getAgent(db, "worker1")!;
  expect(a.autoSpawn).toBe(true);
  expect(a.spawnDisabled).toBe(false);
});

test("re-register replaces card, re-mints token, clears spawn_disabled", () => {
  const db = openDb(":memory:");
  reg.registerAgent(db, cfg, card("w"));
  reg.setSpawnDisabled(db, "w", true);
  const first = reg.getAgent(db, "w")!.tokenHash;
  const { token } = reg.registerAgent(db, cfg, card("w", false));
  expect(reg.getAgent(db, "w")!.autoSpawn).toBe(false);
  expect(reg.getAgent(db, "w")!.spawnDisabled).toBe(false);
  expect(reg.getAgent(db, "w")!.tokenHash).not.toBe(first);
  expect(reg.verifyToken(db, token)).toBe("w");
});

test("session id get/set", () => {
  const db = openDb(":memory:");
  reg.registerAgent(db, cfg, card("w"));
  expect(reg.getSessionId(db, "w")).toBeNull();
  reg.setSessionId(db, "w", "uuid-123");
  expect(reg.getSessionId(db, "w")).toBe("uuid-123");
});

test("cursor and delivered get/advance are independent", () => {
  const db = openDb(":memory:");
  reg.setCursor(db, "c", "w", 5);
  reg.setDelivered(db, "c", "w", 7);
  expect(reg.getCursor(db, "c", "w")).toBe(5);
  expect(reg.getDelivered(db, "c", "w")).toBe(7);
  expect(reg.getCursor(db, "c", "other")).toBe(0); // default
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/registry.test.ts`
Expected: FAIL — cannot find module `../src/registry.ts`.

- [ ] **Step 3: Implement `src/registry.ts`**

```ts
import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { validateAgentCard, type AgentCard, type ValidationCfg } from "./types.ts";

export interface AgentRow {
  id: string; name: string; autoSpawn: boolean; spawnDisabled: boolean;
  sessionId: string | null; tokenHash: string | null; card: AgentCard;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export function registerAgent(db: Database, cfg: ValidationCfg, input: unknown): { card: AgentCard; token: string } {
  const card = validateAgentCard(input, cfg);
  const token = randomUUID();
  const tokenHash = sha256(token);
  db.run(
    `INSERT INTO agents (id, name, description, card_json, session_id, token_hash, auto_spawn, spawn_disabled, created_at)
     VALUES (?, ?, ?, ?, NULL, ?, ?, 0, ?)
     ON CONFLICT(id) DO UPDATE SET
       name=excluded.name, description=excluded.description, card_json=excluded.card_json,
       token_hash=excluded.token_hash, auto_spawn=excluded.auto_spawn, spawn_disabled=0`,
    [card.id, card.name, card.description ?? null, JSON.stringify(card), tokenHash,
     card.autoSpawn ? 1 : 0, Date.now()],
  );
  return { card, token };
}

export function resetToken(db: Database, agentId: string): string | null {
  if (!getAgent(db, agentId)) return null;
  const token = randomUUID();
  db.run("UPDATE agents SET token_hash=? WHERE id=?", [sha256(token), agentId]);
  return token;
}

export function verifyToken(db: Database, token: string): string | null {
  const row = db.query<{ id: string }, [string]>(
    "SELECT id FROM agents WHERE token_hash=?").get(sha256(token));
  return row?.id ?? null;
}

export function getAgent(db: Database, id: string): AgentRow | null {
  const r = db.query<any, [string]>("SELECT * FROM agents WHERE id=?").get(id);
  if (!r) return null;
  return {
    id: r.id, name: r.name, autoSpawn: !!r.auto_spawn, spawnDisabled: !!r.spawn_disabled,
    sessionId: r.session_id, tokenHash: r.token_hash, card: JSON.parse(r.card_json),
  };
}

export function listAgents(db: Database): AgentRow[] {
  return db.query<{ id: string }, []>("SELECT id FROM agents ORDER BY id").all()
    .map((r) => getAgent(db, r.id)!);
}

export function getSessionId(db: Database, id: string): string | null {
  return db.query<{ session_id: string | null }, [string]>(
    "SELECT session_id FROM agents WHERE id=?").get(id)?.session_id ?? null;
}
export function setSessionId(db: Database, id: string, sessionId: string): void {
  db.run("UPDATE agents SET session_id=? WHERE id=?", [sessionId, id]);
}
export function setSpawnDisabled(db: Database, id: string, disabled: boolean): void {
  db.run("UPDATE agents SET spawn_disabled=? WHERE id=?", [disabled ? 1 : 0, id]);
}

function getSeq(db: Database, table: "cursors" | "delivered", c: string, a: string): number {
  const r = db.query<{ last_seq: number }, [string, string]>(
    `SELECT last_seq FROM ${table} WHERE channel_id=? AND agent_id=?`).get(c, a);
  return r?.last_seq ?? 0;
}
function setSeq(db: Database, table: "cursors" | "delivered", c: string, a: string, seq: number): void {
  db.run(
    `INSERT INTO ${table} (channel_id, agent_id, last_seq) VALUES (?, ?, ?)
     ON CONFLICT(channel_id, agent_id) DO UPDATE SET last_seq=excluded.last_seq`,
    [c, a, seq]);
}
export const getCursor = (db: Database, c: string, a: string) => getSeq(db, "cursors", c, a);
export const setCursor = (db: Database, c: string, a: string, s: number) => setSeq(db, "cursors", c, a, s);
export const getDelivered = (db: Database, c: string, a: string) => getSeq(db, "delivered", c, a);
export const setDelivered = (db: Database, c: string, a: string, s: number) => setSeq(db, "delivered", c, a, s);
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test test/registry.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add src/registry.ts test/registry.test.ts
git commit -m "feat: registry — agents, tokens, session ids, cursors, watermarks"
```

---

## Task 4: Channels (rooms, atomic DM, membership, recipients, turn-budget)

**Files:**
- Create: `src/channels.ts`, `test/channels.test.ts`

- [ ] **Step 1: Write the failing test**

Create `test/channels.test.ts`:

```ts
import { test, expect } from "bun:test";
import { openDb } from "../src/db.ts";
import * as ch from "../src/channels.ts";
import * as reg from "../src/registry.ts";

const cfg = { workdirRoot: "/work", allowedTools: ["Read"], envDenylist: ["PATH"], turnBudget: 3 };
function seed(db: any, ids: string[], autoSpawn = true) {
  for (const id of ids) reg.registerAgent(db, cfg, { id, name: id, spawn: { mode: "resumable", cwd: `/work/${id}` }, autoSpawn });
}

test("createRoom adds members and sets budget", () => {
  const db = openDb(":memory:"); seed(db, ["a", "b"]);
  const c = ch.createRoom(db, cfg, "room1", ["a", "b"]);
  expect(c.kind).toBe("room");
  expect(ch.recipients(db, c.id).sort()).toEqual(["a", "b"]);
  expect(ch.getChannel(db, c.id)!.turnBudget).toBe(3);
});

test("getOrCreateDm is idempotent regardless of arg order", () => {
  const db = openDb(":memory:"); seed(db, ["a", "b"]);
  const c1 = ch.getOrCreateDm(db, cfg, "B", "a");
  const c2 = ch.getOrCreateDm(db, cfg, "a", "b");
  expect(c1.id).toBe(c2.id);
  expect(c1.kind).toBe("dm");
  expect(ch.recipients(db, c1.id).sort()).toEqual(["a", "b"]);
});

test("recipientInfos excludes the sender and carries autoSpawn/spawnDisabled", () => {
  const db = openDb(":memory:");
  seed(db, ["a"]); seed(db, ["master"], false);
  const c = ch.createRoom(db, cfg, "r", ["a", "master"]);
  reg.setSpawnDisabled(db, "a", true);
  const infos = ch.recipientInfos(db, c.id, "master");
  expect(infos.map((i) => i.agentId)).toEqual(["a"]);
  expect(infos[0]!.spawnDisabled).toBe(true);
});

test("addMember initializes cursor+delivered to current max (no backfill)", () => {
  const db = openDb(":memory:"); seed(db, ["a", "b"]);
  const c = ch.createRoom(db, cfg, "r", ["a"]);
  db.run("UPDATE channels SET next_seq=6 WHERE id=?", [c.id]); // pretend 5 messages exist
  ch.addMember(db, c.id, "b", false);
  expect(reg.getCursor(db, c.id, "b")).toBe(5);
  expect(reg.getDelivered(db, c.id, "b")).toBe(5);
});

test("chargeTurnBudget decrements once and refuses at zero", () => {
  const db = openDb(":memory:"); seed(db, ["a", "b"]);
  const c = ch.createRoom(db, cfg, "r", ["a", "b"]); // budget 3
  expect(ch.chargeTurnBudget(db, c.id)).toBe(true);  // 2
  expect(ch.chargeTurnBudget(db, c.id)).toBe(true);  // 1
  expect(ch.chargeTurnBudget(db, c.id)).toBe(true);  // 0
  expect(ch.chargeTurnBudget(db, c.id)).toBe(false); // exhausted
  ch.grantBudget(db, c.id, 5);
  expect(ch.chargeTurnBudget(db, c.id)).toBe(true);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/channels.test.ts`
Expected: FAIL — cannot find module `../src/channels.ts`.

- [ ] **Step 3: Implement `src/channels.ts`**

```ts
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { normalizeId } from "./types.ts";
import { getCursor as _c, setCursor, setDelivered } from "./registry.ts";

export interface Channel { id: string; kind: "room" | "dm"; name: string | null; turnBudget: number; }
export interface RecipientInfo { agentId: string; autoSpawn: boolean; spawnDisabled: boolean; }

interface ChannelsCfg { turnBudget: number; }

function rowToChannel(r: any): Channel {
  return { id: r.id, kind: r.kind, name: r.name, turnBudget: r.turn_budget };
}

export function getChannel(db: Database, id: string): Channel | null {
  const r = db.query<any, [string]>("SELECT * FROM channels WHERE id=?").get(id);
  return r ? rowToChannel(r) : null;
}

export function maxSeq(db: Database, channelId: string): number {
  const r = db.query<{ next_seq: number }, [string]>(
    "SELECT next_seq FROM channels WHERE id=?").get(channelId);
  return r ? r.next_seq - 1 : 0;
}

export function createRoom(db: Database, cfg: ChannelsCfg, name: string, members: string[]): Channel {
  const id = `room_${randomUUID()}`;
  const tx = db.transaction(() => {
    db.run("INSERT INTO channels (id, kind, name, dm_key, next_seq, turn_budget, created_at) VALUES (?, 'room', ?, NULL, 1, ?, ?)",
      [id, name, cfg.turnBudget, Date.now()]);
    for (const m of members) addMember(db, id, m, false);
  });
  tx();
  return getChannel(db, id)!;
}

export function getOrCreateDm(db: Database, cfg: ChannelsCfg, a: string, b: string): Channel {
  const [x, y] = [normalizeId(a), normalizeId(b)].sort();
  const dmKey = `${x}|${y}`;
  const id = `dm_${dmKey}`;
  const tx = db.transaction(() => {
    db.run("INSERT INTO channels (id, kind, name, dm_key, next_seq, turn_budget, created_at) VALUES (?, 'dm', NULL, ?, 1, ?, ?) ON CONFLICT(dm_key) DO NOTHING",
      [id, dmKey, cfg.turnBudget, Date.now()]);
    addMember(db, id, x, false);
    addMember(db, id, y, false);
  });
  tx();
  return rowToChannel(db.query<any, [string]>("SELECT * FROM channels WHERE dm_key=?").get(dmKey));
}

export function addMember(db: Database, channelId: string, agentId: string, backfill: boolean): void {
  const id = normalizeId(agentId);
  const res = db.run("INSERT INTO memberships (channel_id, agent_id) VALUES (?, ?) ON CONFLICT DO NOTHING", [channelId, id]);
  if (res.changes === 0) return; // already a member; don't reset cursors
  const start = backfill ? 0 : maxSeq(db, channelId);
  setCursor(db, channelId, id, start);
  setDelivered(db, channelId, id, start);
}

export function isMember(db: Database, channelId: string, agentId: string): boolean {
  return !!db.query<{ x: number }, [string, string]>(
    "SELECT 1 x FROM memberships WHERE channel_id=? AND agent_id=?").get(channelId, agentId);
}

export function recipients(db: Database, channelId: string): string[] {
  return db.query<{ agent_id: string }, [string]>(
    "SELECT agent_id FROM memberships WHERE channel_id=?").all(channelId).map((r) => r.agent_id);
}

export function recipientInfos(db: Database, channelId: string, excludeSenderId: string): RecipientInfo[] {
  return db.query<any, [string, string]>(
    `SELECT a.id agent_id, a.auto_spawn, a.spawn_disabled
       FROM memberships m JOIN agents a ON a.id = m.agent_id
      WHERE m.channel_id=? AND m.agent_id != ?`).all(channelId, excludeSenderId)
    .map((r) => ({ agentId: r.agent_id, autoSpawn: !!r.auto_spawn, spawnDisabled: !!r.spawn_disabled }));
}

/** Atomic per-channel budget gate (spec §7.4): returns true if a unit was charged. */
export function chargeTurnBudget(db: Database, channelId: string): boolean {
  return db.run("UPDATE channels SET turn_budget = turn_budget - 1 WHERE id=? AND turn_budget > 0",
    [channelId]).changes === 1;
}
export function grantBudget(db: Database, channelId: string, turns: number): void {
  db.run("UPDATE channels SET turn_budget = turn_budget + ? WHERE id=?", [turns, channelId]);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test test/channels.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add src/channels.ts test/channels.test.ts
git commit -m "feat: channels — rooms, atomic DM, membership, recipients, turn budget"
```

---

## Task 5: Messages (monotonic seq, idempotent append, unread query)

**Files:**
- Create: `src/messages.ts`, `test/messages.test.ts`

- [ ] **Step 1: Write the failing test**

Create `test/messages.test.ts`:

```ts
import { test, expect } from "bun:test";
import { openDb } from "../src/db.ts";
import * as msg from "../src/messages.ts";

function room(db: any, id = "c") {
  db.run("INSERT INTO channels (id, kind, next_seq, turn_budget, created_at) VALUES (?, 'room', 1, 20, 0)", [id]);
  return id;
}
const nm = (id: string, sender: string, channelId = "c") => ({
  id, channelId, senderId: sender, role: "agent" as const, kind: "text" as const, content: { text: id }, ts: 1,
});

test("appendMessage assigns monotonic seq per channel", () => {
  const db = openDb(":memory:"); room(db);
  expect(msg.appendMessage(db, nm("m1", "a")).seq).toBe(1);
  expect(msg.appendMessage(db, nm("m2", "a")).seq).toBe(2);
});

test("appendMessage is idempotent on id (no new seq, returns existing)", () => {
  const db = openDb(":memory:"); room(db);
  const first = msg.appendMessage(db, nm("m1", "a"));
  const again = msg.appendMessage(db, nm("m1", "a"));
  expect(again.seq).toBe(first.seq);
  expect(db.query("SELECT COUNT(*) n FROM messages").get()).toEqual({ n: 1 });
  expect(db.query("SELECT next_seq FROM channels WHERE id='c'").get()).toEqual({ next_seq: 2 });
});

test("unreadFrom returns seq>since AND excludes the agent's own messages", () => {
  const db = openDb(":memory:"); room(db);
  msg.appendMessage(db, nm("m1", "a"));     // seq 1
  msg.appendMessage(db, nm("m2", "w"));     // seq 2 (own)
  msg.appendMessage(db, nm("m3", "a"));     // seq 3
  const unread = msg.unreadFrom(db, "c", "w", 0);
  expect(unread.map((m) => m.id)).toEqual(["m1", "m3"]);
});

test("getSince returns all messages with seq > since", () => {
  const db = openDb(":memory:"); room(db);
  msg.appendMessage(db, nm("m1", "a"));
  msg.appendMessage(db, nm("m2", "a"));
  expect(msg.getSince(db, "c", 1).map((m) => m.id)).toEqual(["m2"]);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/messages.test.ts`
Expected: FAIL — cannot find module `../src/messages.ts`.

- [ ] **Step 3: Implement `src/messages.ts`**

```ts
import type { Database } from "bun:sqlite";
import type { Message, NewMessage } from "./types.ts";

function rowToMessage(r: any): Message {
  return {
    id: r.id, channelId: r.channel_id, seq: r.seq, senderId: r.sender_id, ts: r.ts,
    role: r.role, kind: r.kind, content: JSON.parse(r.content_json), inReplyTo: r.in_reply_to,
  };
}

export function getMessageById(db: Database, id: string): Message | null {
  const r = db.query<any, [string]>("SELECT * FROM messages WHERE id=?").get(id);
  return r ? rowToMessage(r) : null;
}

/** Append with per-channel monotonic seq; idempotent on message id (spec §5.2/5.3). */
export function appendMessage(db: Database, m: NewMessage): Message {
  const tx = db.transaction(() => {
    const ch = db.query<{ next_seq: number }, [string]>(
      "SELECT next_seq FROM channels WHERE id=?").get(m.channelId);
    if (!ch) throw new Error(`no such channel: ${m.channelId}`);
    const res = db.run(
      `INSERT INTO messages (id, channel_id, seq, sender_id, role, kind, content_json, in_reply_to, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
      [m.id, m.channelId, ch.next_seq, m.senderId, m.role, m.kind,
       JSON.stringify(m.content), m.inReplyTo ?? null, m.ts]);
    if (res.changes === 1) {
      db.run("UPDATE channels SET next_seq = next_seq + 1 WHERE id=?", [m.channelId]);
    }
    return getMessageById(db, m.id)!;
  });
  return tx();
}

export function getSince(db: Database, channelId: string, sinceSeq: number): Message[] {
  return db.query<any, [string, number]>(
    "SELECT * FROM messages WHERE channel_id=? AND seq > ? ORDER BY seq").all(channelId, sinceSeq)
    .map(rowToMessage);
}

/** Canonical unread (spec §5.1): seq > since AND not the agent's own messages. */
export function unreadFrom(db: Database, channelId: string, agentId: string, sinceSeq: number): Message[] {
  return db.query<any, [string, number, string]>(
    "SELECT * FROM messages WHERE channel_id=? AND seq > ? AND sender_id != ? ORDER BY seq")
    .all(channelId, sinceSeq, agentId).map(rowToMessage);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test test/messages.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add src/messages.ts test/messages.test.ts
git commit -m "feat: messages — monotonic seq, idempotent append, canonical unread"
```

---

## Task 6: Router (pure planner)

**Files:**
- Create: `src/router.ts`, `test/router.test.ts`

- [ ] **Step 1: Write the failing test**

Create `test/router.test.ts`:

```ts
import { test, expect } from "bun:test";
import { plan } from "../src/router.ts";
import type { RecipientInfo } from "../src/channels.ts";

const r = (agentId: string, autoSpawn: boolean, spawnDisabled = false): RecipientInfo => ({ agentId, autoSpawn, spawnDisabled });

test("warm autoSpawn agent → poke (not spawn)", () => {
  const p = plan([r("a", true)], new Set(["a"]), "sender");
  expect(p).toEqual({ pokes: ["a"], spawns: [] });
});

test("cold autoSpawn agent → spawn", () => {
  const p = plan([r("a", true)], new Set(), "sender");
  expect(p).toEqual({ pokes: [], spawns: ["a"] });
});

test("warm non-autoSpawn (master) → poke, never spawn", () => {
  const p = plan([r("master", false)], new Set(["master"]), "sender");
  expect(p).toEqual({ pokes: ["master"], spawns: [] });
});

test("cold non-autoSpawn → neither poke nor spawn", () => {
  const p = plan([r("master", false)], new Set(), "sender");
  expect(p).toEqual({ pokes: [], spawns: [] });
});

test("cold autoSpawn but spawn_disabled → no spawn", () => {
  const p = plan([r("a", true, true)], new Set(), "sender");
  expect(p).toEqual({ pokes: [], spawns: [] });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/router.test.ts`
Expected: FAIL — cannot find module `../src/router.ts`.

- [ ] **Step 3: Implement `src/router.ts`**

```ts
import type { RecipientInfo } from "./channels.ts";

export interface Plan { pokes: string[]; spawns: string[]; }

/**
 * Pure planner (spec §7 step 4). `recipients` already excludes the sender.
 * - pokes:  every WARM recipient (any autoSpawn) — notify connected members incl. master.
 * - spawns: every COLD recipient WHERE autoSpawn AND NOT spawnDisabled.
 * autoSpawn gates cold→spawn only; it never excludes a warm member from a poke.
 */
export function plan(recipients: RecipientInfo[], warmSet: Set<string>, _senderId: string): Plan {
  const pokes: string[] = [];
  const spawns: string[] = [];
  for (const r of recipients) {
    if (warmSet.has(r.agentId)) pokes.push(r.agentId);
    else if (r.autoSpawn && !r.spawnDisabled) spawns.push(r.agentId);
  }
  return { pokes, spawns };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test test/router.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add src/router.ts test/router.test.ts
git commit -m "feat: pure router planner (poke warm, spawn cold autoSpawn)"
```

---

## Task 7: Auth (two-tier token resolution)

**Files:**
- Create: `src/auth.ts`, `test/auth.test.ts`

- [ ] **Step 1: Write the failing test**

Create `test/auth.test.ts`:

```ts
import { test, expect } from "bun:test";
import { openDb } from "../src/db.ts";
import * as reg from "../src/registry.ts";
import { resolveAuth, bearerFrom } from "../src/auth.ts";

const vcfg = { workdirRoot: "/work", allowedTools: ["Read"], envDenylist: ["PATH"] };

test("admin token → admin tier", () => {
  const db = openDb(":memory:");
  expect(resolveAuth(db, "ADMIN", "ADMIN")).toEqual({ tier: "admin" });
});

test("per-agent token → agent tier scoped to that id", () => {
  const db = openDb(":memory:");
  const { token } = reg.registerAgent(db, vcfg, { id: "w", name: "w", spawn: { mode: "resumable", cwd: "/work/w" }, autoSpawn: true });
  expect(resolveAuth(db, "ADMIN", token)).toEqual({ tier: "agent", agentId: "w" });
});

test("unknown token → null; empty admin token never matches", () => {
  const db = openDb(":memory:");
  expect(resolveAuth(db, "ADMIN", "nope")).toBeNull();
  expect(resolveAuth(db, "", "")).toBeNull();
});

test("bearerFrom parses Authorization header", () => {
  expect(bearerFrom(new Headers({ Authorization: "Bearer xyz" }))).toBe("xyz");
  expect(bearerFrom(new Headers())).toBeNull();
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/auth.test.ts`
Expected: FAIL — cannot find module `../src/auth.ts`.

- [ ] **Step 3: Implement `src/auth.ts`**

```ts
import type { Database } from "bun:sqlite";
import { verifyToken } from "./registry.ts";

export type Auth = { tier: "admin" } | { tier: "agent"; agentId: string };

export function bearerFrom(headers: Headers): string | null {
  const h = headers.get("authorization");
  if (!h) return null;
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1]! : null;
}

/** spec §3: admin = matches non-empty A2A_ADMIN_TOKEN; else per-agent token; else null. */
export function resolveAuth(db: Database, adminToken: string, bearer: string | null): Auth | null {
  if (!bearer) return null;
  if (adminToken !== "" && bearer === adminToken) return { tier: "admin" };
  const agentId = verifyToken(db, bearer);
  return agentId ? { tier: "agent", agentId } : null;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test test/auth.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add src/auth.ts test/auth.test.ts
git commit -m "feat: two-tier auth token resolution"
```

---

## Task 8: SpawnWorker interface + fake (test seam) + real impl

**Files:**
- Create: `src/spawnWorker.ts`, `test/helpers.ts`, `test/spawnWorker.test.ts`

- [ ] **Step 1: Write the failing test for the fake worker seam**

Create `test/helpers.ts`:

```ts
import { openDb } from "../src/db.ts";
import type { Database } from "bun:sqlite";
import type { SpawnWorker, SpawnInput, SpawnResult } from "../src/spawnWorker.ts";

export function freshDb(): Database { return openDb(":memory:"); }

/** Deterministic, in-memory SpawnWorker. Records calls; lets tests script results. */
export class FakeSpawnWorker implements SpawnWorker {
  calls: SpawnInput[] = [];
  onRun: (input: SpawnInput) => Promise<SpawnResult> | SpawnResult = (i) => ({
    exitCode: 0, sessionId: i.sessionId ?? i.uuid, pid: 4242, stdout: "{}", stderr: "", timedOut: false,
  });
  async run(input: SpawnInput): Promise<SpawnResult> {
    this.calls.push(input);
    const res = await this.onRun(input);
    if (res.pid != null) input.onStart?.(res.pid); // exercise the two-phase pid path
    return res;
  }
}
```

Create `test/spawnWorker.test.ts`:

```ts
import { test, expect } from "bun:test";
import { FakeSpawnWorker } from "./helpers.ts";
import { buildArgv } from "../src/spawnWorker.ts";

test("FakeSpawnWorker records calls and returns scripted results", async () => {
  const w = new FakeSpawnWorker();
  w.onRun = () => ({ exitCode: 1, sessionId: null, pid: 9, stdout: "", stderr: "boom", timedOut: false });
  const res = await w.run({
    agentId: "a", sessionId: null, uuid: "u1", prompt: "go", cwd: "/work/a",
    env: {}, timeoutMs: 1000, claudeBin: "claude",
  });
  expect(res.exitCode).toBe(1);
  expect(w.calls[0]!.uuid).toBe("u1");
});

test("buildArgv uses --session-id on first spawn and --resume thereafter", () => {
  const first = buildArgv({ agentId: "a", sessionId: null, uuid: "u1", prompt: "go", cwd: "/w", env: {}, timeoutMs: 1, claudeBin: "claude" });
  expect(first).toContain("--session-id"); expect(first).toContain("u1");
  expect(first).toContain("-p"); expect(first).toContain("go");

  const resumed = buildArgv({ agentId: "a", sessionId: "sid", uuid: "u1", prompt: "go", cwd: "/w", env: {}, timeoutMs: 1, claudeBin: "claude" });
  expect(resumed).toContain("--resume"); expect(resumed).toContain("sid");
  expect(resumed).not.toContain("--session-id");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/spawnWorker.test.ts`
Expected: FAIL — cannot find module `../src/spawnWorker.ts`.

- [ ] **Step 3: Implement `src/spawnWorker.ts`**

```ts
export interface SpawnInput {
  agentId: string; sessionId: string | null; uuid: string;
  prompt: string; cwd: string; env: Record<string, string>; model?: string;
  allowedTools?: string[]; systemPromptAppend?: string; timeoutMs: number; claudeBin: string;
  onStart?: (pid: number) => void;
}
export interface SpawnResult {
  exitCode: number; sessionId: string | null; pid: number | null;
  stdout: string; stderr: string; timedOut: boolean;
}
export interface SpawnWorker { run(input: SpawnInput): Promise<SpawnResult>; }

/** Build the claude argv (spec §6, §7.1). First spawn sets the session id; later resumes it. */
export function buildArgv(i: SpawnInput): string[] {
  const argv = [i.claudeBin, "--output-format", "json"];
  if (i.sessionId) argv.push("--resume", i.sessionId);
  else argv.push("--session-id", i.uuid);
  if (i.model) argv.push("--model", i.model);
  if (i.allowedTools?.length) argv.push("--allowedTools", i.allowedTools.join(","));
  if (i.systemPromptAppend) argv.push("--append-system-prompt", i.systemPromptAppend);
  argv.push("-p", i.prompt);
  return argv;
}

/** Parse the session_id from `claude --output-format json` stdout; null if absent. */
export function parseSessionId(stdout: string): string | null {
  try {
    const j = JSON.parse(stdout);
    return (j.session_id ?? j.sessionId ?? null) as string | null;
  } catch { return null; }
}

export const realSpawnWorker: SpawnWorker = {
  async run(i: SpawnInput): Promise<SpawnResult> {
    const argv = buildArgv(i);
    const proc = Bun.spawn(argv, {
      cwd: i.cwd,
      env: { ...process.env, ...i.env },
      stdout: "pipe", stderr: "pipe",
    });
    const pid = proc.pid;
    i.onStart?.(pid);
    const timer = setTimeout(() => { try { proc.kill(); } catch {} }, i.timeoutMs);
    let timedOut = false;
    try {
      const exitCode = await proc.exited;
      clearTimeout(timer);
      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      if (exitCode !== 0 && stderr.length === 0 && stdout.length === 0) timedOut = true;
      return { exitCode, sessionId: parseSessionId(stdout), pid, stdout, stderr, timedOut };
    } catch (e) {
      clearTimeout(timer);
      return { exitCode: -1, sessionId: null, pid, stdout: "", stderr: String(e), timedOut };
    }
  },
};
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test test/spawnWorker.test.ts`
Expected: PASS (2 tests).

> Note: `realSpawnWorker` is never exercised by tests (it would launch `claude`). Only `buildArgv`/`parseSessionId` and the `FakeSpawnWorker` are tested. The real worker is validated manually on the WSL host during Task 12's boot probe.

- [ ] **Step 5: Commit**

```bash
git add src/spawnWorker.ts test/helpers.ts test/spawnWorker.test.ts
git commit -m "feat: spawnWorker interface, argv builder, fake test seam"
```

---

## Task 9: Orchestrator (queue, single-flight, watermark, drain, fallback, retry)

This is the correctness core (spec §7.1–§7.4, §8). Implement carefully and run the full
test set — each test pins a hard-won invariant from the design review.

**Files:**
- Create: `src/orchestrator.ts`, `test/orchestrator.test.ts`
- Modify: `test/helpers.ts` (add `TestClock`)

- [ ] **Step 1: Add `TestClock` to `test/helpers.ts`**

Append to `test/helpers.ts`:

```ts
import type { OrchestratorClock } from "../src/orchestrator.ts";

/** Deterministic clock: timers fire only when the test calls fire()/fireAll(). */
export class TestClock implements OrchestratorClock {
  t = 0;
  private timers = new Map<number, () => void>();
  private nextId = 1;
  now() { return this.t; }
  setTimer(fn: () => void, _ms: number): unknown { const id = this.nextId++; this.timers.set(id, fn); return id; }
  clearTimer(h: unknown): void { this.timers.delete(h as number); }
  pending(): number { return this.timers.size; }
  fireAll(): void { const snap = [...this.timers]; this.timers.clear(); for (const [, fn] of snap) fn(); }
}
```

- [ ] **Step 2: Write the failing tests**

Create `test/orchestrator.test.ts`:

```ts
import { test, expect } from "bun:test";
import { freshDb, FakeSpawnWorker, TestClock } from "./helpers.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import * as reg from "../src/registry.ts";
import * as ch from "../src/channels.ts";
import * as msg from "../src/messages.ts";
import { randomUUID } from "node:crypto";

const vcfg = { workdirRoot: "/work", allowedTools: ["Read"], envDenylist: ["PATH"], turnBudget: 50 };
const ocfg = { maxConcurrentSlaves: 4, spawnRetries: 2, spawnTimeoutMs: 1000, pokeFallbackMs: 30000, claudeBin: "claude", serverUrl: "http://x" };

function setup(autoSpawn = true) {
  const db = freshDb();
  reg.registerAgent(db, vcfg, { id: "w", name: "w", spawn: { mode: "resumable", cwd: "/work/w" }, autoSpawn });
  reg.registerAgent(db, vcfg, { id: "boss", name: "boss", spawn: { mode: "resumable", cwd: "/work/boss" }, autoSpawn: false });
  const c = ch.createRoom(db, vcfg, "r", ["w", "boss"]);
  return { db, c };
}
const post = (db: any, channelId: string, sender: string) => msg.appendMessage(db, {
  id: randomUUID(), channelId, senderId: sender, role: "agent", kind: "text", content: { text: "hi" }, ts: 1,
});

test("cold autoSpawn agent with unread → one spawn, watermark advances", async () => {
  const { db, c } = setup();
  post(db, c.id, "boss");
  const w = new FakeSpawnWorker();
  const orch = new Orchestrator(db, ocfg, w, new TestClock());
  orch.enqueue("w");
  await orch.idle();
  expect(w.calls.length).toBe(1);
  expect(reg.getDelivered(db, c.id, "w")).toBe(1);                 // committed on success
  expect(db.query("SELECT status FROM spawn_runs").get()).toEqual({ status: "ok" });
});

test("C-1: successful silent slave is NOT re-spawned", async () => {
  const { db, c } = setup();
  post(db, c.id, "boss");
  const w = new FakeSpawnWorker(); // default: exit 0, no messages sent
  const orch = new Orchestrator(db, ocfg, w, new TestClock());
  orch.enqueue("w");
  await orch.idle();
  expect(w.calls.length).toBe(1); // watermark advanced, no loop
});

test("NEW-C-2: message arriving during the run is caught by drain-on-exit", async () => {
  const { db, c } = setup();
  post(db, c.id, "boss"); // seq 1
  const w = new FakeSpawnWorker();
  let first = true;
  w.onRun = (i) => {
    if (first) { first = false; post(db, c.id, "boss"); } // seq 2 arrives mid-run
    return { exitCode: 0, sessionId: i.sessionId ?? i.uuid, pid: 1, stdout: "{}", stderr: "", timedOut: false };
  };
  const orch = new Orchestrator(db, ocfg, w, new TestClock());
  orch.enqueue("w");
  await orch.idle();
  expect(w.calls.length).toBe(2);                 // drain re-spawned for seq 2
  expect(reg.getDelivered(db, c.id, "w")).toBe(2); // fully caught up
});

test("fail → bounded retries → spawn_disabled + system note", async () => {
  const { db, c } = setup();
  post(db, c.id, "boss");
  const w = new FakeSpawnWorker();
  w.onRun = () => ({ exitCode: 1, sessionId: null, pid: 7, stdout: "", stderr: "boom", timedOut: false });
  const orch = new Orchestrator(db, ocfg, w, new TestClock());
  orch.enqueue("w");
  await orch.idle();
  expect(w.calls.length).toBe(3);                          // 1 + spawnRetries(2)
  expect(reg.getAgent(db, "w")!.spawnDisabled).toBe(true);
  const sys = db.query<{ n: number }, []>("SELECT COUNT(*) n FROM messages WHERE role='system'").get()!;
  expect(sys.n).toBeGreaterThan(0);
});

test("DB single-flight: a pre-existing running row blocks a new spawn", async () => {
  const { db, c } = setup();
  post(db, c.id, "boss");
  db.run("INSERT INTO spawn_runs (id, agent_id, status, started_at) VALUES ('r0','w','running',0)");
  const w = new FakeSpawnWorker();
  const orch = new Orchestrator(db, ocfg, w, new TestClock());
  orch.enqueue("w");
  await orch.idle();
  expect(w.calls.length).toBe(0); // unique-index violation → dropped
});

test("fallback timer: fires a spawn; noteAgentActivity cancels it", async () => {
  const { db, c } = setup();
  post(db, c.id, "boss");
  const w = new FakeSpawnWorker();
  const clock = new TestClock();
  const orch = new Orchestrator(db, ocfg, w, clock);

  orch.armFallback("w");
  orch.armFallback("w");                 // coalesced
  expect(clock.pending()).toBe(1);
  orch.noteAgentActivity("w");           // cancel
  clock.fireAll();
  await orch.idle();
  expect(w.calls.length).toBe(0);

  orch.armFallback("w");
  clock.fireAll();                       // fire → enqueue → spawn
  await orch.idle();
  expect(w.calls.length).toBe(1);
});

test("reconcile kills running pids, marks crashed, re-enqueues unread", async () => {
  const { db, c } = setup();
  post(db, c.id, "boss");
  db.run("INSERT INTO spawn_runs (id, agent_id, pid, status, started_at) VALUES ('r0','w',1234,'running',0)");
  const killed: number[] = [];
  const w = new FakeSpawnWorker();
  const orch = new Orchestrator(db, ocfg, w, new TestClock());
  orch.reconcile((pid) => killed.push(pid));
  await orch.idle();
  expect(killed).toEqual([1234]);
  expect(db.query("SELECT status FROM spawn_runs WHERE id='r0'").get()).toEqual({ status: "crashed" });
  expect(w.calls.length).toBe(1); // re-enqueued and ran
});
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `bun test test/orchestrator.test.ts`
Expected: FAIL — cannot find module `../src/orchestrator.ts`.

- [ ] **Step 4: Implement `src/orchestrator.ts`**

```ts
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import * as reg from "./registry.ts";
import * as ch from "./channels.ts";
import * as msg from "./messages.ts";
import type { SpawnWorker, SpawnInput } from "./spawnWorker.ts";

export interface OrchestratorCfg {
  maxConcurrentSlaves: number; spawnRetries: number; spawnTimeoutMs: number;
  pokeFallbackMs: number; claudeBin: string; serverUrl: string;
}
export interface OrchestratorClock {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(t: unknown): void;
}
const realClock: OrchestratorClock = {
  now: () => Date.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
};

class SkipSpawn extends Error {}

export function defaultWakePrompt(agentId: string): string {
  return `You are agent ${agentId}. New activity arrived in your A2A channels. ` +
    `Run \`a2a inbox\` to see what is unread, then for each channel with unread run ` +
    `\`a2a read --channel <id>\` (reads and advances your cursor), do the work, and ` +
    `\`a2a send --channel <id> --text "..."\` to reply.`;
}

export class Orchestrator {
  private queue: string[] = [];
  private running = new Set<string>();
  private retries = new Map<string, number>();
  private fallbacks = new Map<string, unknown>();
  private idleWaiters: (() => void)[] = [];

  constructor(
    private db: Database,
    private cfg: OrchestratorCfg,
    private worker: SpawnWorker,
    private clock: OrchestratorClock = realClock,
  ) {}

  // --- spawn condition (spec §7.2 canonical) ---
  private memberChannels(agentId: string): string[] {
    return this.db.query<{ channel_id: string }, [string]>(
      "SELECT channel_id FROM memberships WHERE agent_id=?").all(agentId).map((r) => r.channel_id);
  }
  private wakeSet(agentId: string): Record<string, number> {
    const out: Record<string, number> = {};
    for (const c of this.memberChannels(agentId)) {
      const delivered = reg.getDelivered(this.db, c, agentId);
      if (msg.unreadFrom(this.db, c, agentId, delivered).length > 0) out[c] = ch.maxSeq(this.db, c);
    }
    return out;
  }
  private spawnable(agentId: string): boolean {
    const a = reg.getAgent(this.db, agentId);
    if (!a || !a.autoSpawn || a.spawnDisabled) return false;
    return Object.keys(this.wakeSet(agentId)).length > 0;
  }

  // --- public surface ---
  enqueue(agentId: string): void {
    if (this.running.has(agentId) || this.queue.includes(agentId)) return; // dedup (spec §7.1)
    this.queue.push(agentId);
    this.pump();
  }
  armFallback(agentId: string): void {
    if (this.fallbacks.has(agentId)) return; // coalesce (spec §7.3)
    const t = this.clock.setTimer(() => {
      this.fallbacks.delete(agentId);
      if (this.spawnable(agentId)) this.enqueue(agentId);
    }, this.cfg.pokeFallbackMs);
    this.fallbacks.set(agentId, t);
  }
  noteAgentActivity(agentId: string): void {
    const t = this.fallbacks.get(agentId);
    if (t !== undefined) { this.clock.clearTimer(t); this.fallbacks.delete(agentId); }
  }
  idle(): Promise<void> {
    if (this.running.size === 0 && this.queue.length === 0) return Promise.resolve();
    return new Promise((res) => this.idleWaiters.push(res));
  }

  // spec §8 boot reconciliation
  reconcile(killPid: (pid: number) => void): void {
    const rows = this.db.query<{ id: string; pid: number | null }, []>(
      "SELECT id, pid FROM spawn_runs WHERE status='running'").all();
    for (const r of rows) {
      if (r.pid != null) { try { killPid(r.pid); } catch { /* best-effort */ } }
      this.db.run("UPDATE spawn_runs SET status='crashed', ended_at=? WHERE id=?", [this.clock.now(), r.id]);
    }
    for (const a of reg.listAgents(this.db)) if (this.spawnable(a.id)) this.enqueue(a.id);
  }

  // --- internals ---
  private pump(): void {
    while (this.running.size < this.cfg.maxConcurrentSlaves && this.queue.length > 0) {
      const agentId = this.queue.shift()!;
      this.running.add(agentId);
      void this.spawnOne(agentId).then((ran) => ran, () => false).then((ran) => {
        this.running.delete(agentId);
        // Re-enqueue ONLY if we actually ran the worker this round (drain-on-exit AND retry,
        // spec §7.2). A dropped spawn (no-work or single-flight lock held by an orphan/another
        // process) returns ran=false → no re-enqueue, so it cannot livelock; an orphan row is
        // cleared later by reconcile() (spec §8). The agent has just left the running set, so a
        // direct push is race-free.
        if (ran && this.spawnable(agentId)) this.queue.push(agentId);
        this.pump();
        this.maybeIdle();
      });
    }
    this.maybeIdle();
  }
  private maybeIdle(): void {
    if (this.running.size === 0 && this.queue.length === 0) {
      const ws = this.idleWaiters.splice(0); for (const w of ws) w();
    }
  }

  /** Returns true iff the worker was actually run (so pump may re-enqueue for drain/retry). */
  private async spawnOne(agentId: string): Promise<boolean> {
    const a = reg.getAgent(this.db, agentId);
    if (!a) return false;

    // Acquire single-flight lock + snapshot wake-set atomically (spec §7.1).
    const runId = randomUUID();
    let wake: Record<string, number>;
    try {
      wake = this.db.transaction(() => {
        const w = this.wakeSet(agentId);
        if (Object.keys(w).length === 0) throw new SkipSpawn();
        this.db.run(
          "INSERT INTO spawn_runs (id, agent_id, pid, wake_set_json, started_at, status) VALUES (?, ?, NULL, ?, ?, 'running')",
          [runId, agentId, JSON.stringify(w), this.clock.now()]);
        return w;
      })();
    } catch (e) {
      // SkipSpawn (no work) OR unique-index violation (already running → orphan/other process).
      // Either way we did NOT run the worker → return false so pump does not re-enqueue.
      return false;
    }

    const sessionId = reg.getSessionId(this.db, agentId);
    const token = reg.resetToken(this.db, agentId) ?? "";  // fresh per-spawn token (we store only the hash)
    const input: SpawnInput = {
      agentId, sessionId, uuid: randomUUID(),
      prompt: a.card.spawn.wakePrompt ?? defaultWakePrompt(agentId),
      cwd: a.card.spawn.cwd, model: a.card.spawn.model,
      allowedTools: a.card.spawn.allowedTools, systemPromptAppend: a.card.spawn.systemPromptAppend,
      env: {
        ...(a.card.spawn.env ?? {}),
        A2A_SERVER_URL: this.cfg.serverUrl, A2A_AGENT_ID: agentId, A2A_TOKEN: token,
      },
      timeoutMs: this.cfg.spawnTimeoutMs, claudeBin: this.cfg.claudeBin,
      onStart: (pid) => this.db.run("UPDATE spawn_runs SET pid=? WHERE id=?", [pid, runId]),
    };

    const res = await this.worker.run(input);
    const ok = res.exitCode === 0 && !res.timedOut;
    this.db.run("UPDATE spawn_runs SET ended_at=?, exit_code=?, status=? WHERE id=?",
      [this.clock.now(), res.exitCode, ok ? "ok" : (res.timedOut ? "timeout" : "fail"), runId]);

    if (ok) {
      if (!sessionId && res.sessionId) reg.setSessionId(this.db, agentId, res.sessionId);
      for (const [c, seq] of Object.entries(wake)) reg.setDelivered(this.db, c, agentId, seq); // commit watermark
      this.retries.set(agentId, 0);
    } else {
      const n = (this.retries.get(agentId) ?? 0) + 1;
      this.retries.set(agentId, n);
      if (n > this.cfg.spawnRetries) {
        reg.setSpawnDisabled(this.db, agentId, true);
        this.retries.set(agentId, 0);
        this.systemNote(agentId, `agent ${agentId} disabled after ${n} failed spawns`);
      }
    }
    // Re-enqueue is decided by pump() (which gates on this `true` return), AFTER this agent
    // leaves the running set — so drain/retry are not swallowed by enqueue dedup.
    return true;
  }

  private systemNote(agentId: string, text: string): void {
    for (const c of this.memberChannels(agentId)) {
      msg.appendMessage(this.db, {
        id: randomUUID(), channelId: c, senderId: "system", role: "system",
        kind: "event", content: { type: "spawn_failed", text }, ts: this.clock.now(),
      });
    }
  }
}
```

> **Retry/backoff note (deliberate, not a placeholder):** in-process retries are *count-capped*
> (`spawnRetries`) with immediate re-queue — no time delay. "Capped retry" from the spec is
> satisfied by the bounded attempt count; a timed backoff is unnecessary on a single host and
> would complicate the deterministic test clock. After the cap, `spawn_disabled` stops the loop.

- [ ] **Step 5: Run tests to verify they pass**

Run: `bun test test/orchestrator.test.ts`
Expected: PASS (7 tests).

- [ ] **Step 6: Commit**

```bash
git add src/orchestrator.ts test/orchestrator.test.ts test/helpers.ts
git commit -m "feat: orchestrator — single-flight, watermark, drain, fallback, retry, reconcile"
```

---

## Task 10: SSE registry (per-agent connection set)

**Files:**
- Create: `src/sse.ts`, `test/sse.test.ts`

- [ ] **Step 1: Write the failing test**

Create `test/sse.test.ts`:

```ts
import { test, expect } from "bun:test";
import { Sse } from "../src/sse.ts";

function fakeSink() { const out: string[] = []; return { out, write: (e: string) => out.push(e) }; }

test("subscribe makes an agent warm; unsubscribe makes it cold", () => {
  const sse = new Sse();
  const s = fakeSink();
  const off = sse.subscribe("a", s);
  expect(sse.warmAgents().has("a")).toBe(true);
  off();
  expect(sse.warmAgents().has("a")).toBe(false);
});

test("poke fans out to all of an agent's connections", () => {
  const sse = new Sse();
  const s1 = fakeSink(); const s2 = fakeSink();
  sse.subscribe("a", s1); sse.subscribe("a", s2);
  sse.poke("a", { channelId: "c", seq: 3 });
  expect(s1.out.length).toBe(1);
  expect(s2.out.length).toBe(1);
  expect(s1.out[0]!).toContain("data:");
  expect(s1.out[0]!).toContain('"channelId":"c"');
});

test("poke to an agent with no connections is a no-op", () => {
  const sse = new Sse();
  expect(() => sse.poke("nobody", { x: 1 })).not.toThrow();
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/sse.test.ts`
Expected: FAIL — cannot find module `../src/sse.ts`.

- [ ] **Step 3: Implement `src/sse.ts`**

```ts
export interface SseSink { write(event: string): void; }

export class Sse {
  private conns = new Map<string, Set<SseSink>>();

  subscribe(agentId: string, sink: SseSink): () => void {
    let set = this.conns.get(agentId);
    if (!set) { set = new Set(); this.conns.set(agentId, set); }
    set.add(sink);
    return () => {
      const s = this.conns.get(agentId);
      if (!s) return;
      s.delete(sink);
      if (s.size === 0) this.conns.delete(agentId);
    };
  }

  poke(agentId: string, payload: unknown): void {
    const set = this.conns.get(agentId);
    if (!set) return;
    const event = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const sink of set) { try { sink.write(event); } catch { /* drop dead sink */ } }
  }

  isWarm(agentId: string): boolean { return this.conns.has(agentId); }
  warmAgents(): Set<string> { return new Set(this.conns.keys()); }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test test/sse.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add src/sse.ts test/sse.test.ts
git commit -m "feat: sse registry — per-agent connection set, poke fan-out"
```

---

## Task 11: HTTP app (routes, auth tiers, send→plan→poke/spawn flow)

**Files:**
- Create: `src/http.ts`, `test/http.test.ts`

- [ ] **Step 1: Write the failing test**

Create `test/http.test.ts`:

```ts
import { test, expect } from "bun:test";
import { freshDb, FakeSpawnWorker, TestClock } from "./helpers.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import { Sse } from "../src/sse.ts";
import { buildApp } from "../src/http.ts";

const ADMIN = "ADMIN_SECRET";
function makeApp() {
  const db = freshDb();
  const cfg = {
    adminToken: ADMIN, turnBudget: 20, inboxPeek: 20,
    workdirRoot: "/work", allowedTools: ["Read"], envDenylist: ["PATH"],
    maxConcurrentSlaves: 4, spawnRetries: 2, spawnTimeoutMs: 1000, pokeFallbackMs: 30000,
    claudeBin: "claude", serverUrl: "http://x",
  };
  const worker = new FakeSpawnWorker();
  const sse = new Sse();
  const orch = new Orchestrator(db, cfg as any, worker, new TestClock());
  const app = buildApp({ db, cfg: cfg as any, orchestrator: orch, sse, now: () => 1 });
  return { db, app, worker, orch, sse };
}
const J = (method: string, path: string, token: string | null, body?: unknown) =>
  new Request("http://x" + path, {
    method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function registerAgent(app: any, id: string, autoSpawn = true) {
  const res = await app(J("POST", "/agents", ADMIN, { id, name: id, spawn: { mode: "resumable", cwd: `/work/${id}` }, autoSpawn }));
  return (await res.json()).token as string;
}

test("admin-only routes reject agent tokens", async () => {
  const { app } = makeApp();
  const tok = await registerAgent(app, "w");
  const res = await app(J("POST", "/channels", tok, { name: "r", members: ["w"] }));
  expect(res.status).toBe(403);
});

test("send by a member appends and spawns a cold autoSpawn recipient", async () => {
  const { app, worker, orch } = makeApp();
  const bossTok = await registerAgent(app, "boss", false);
  await registerAgent(app, "w", true);
  const room = await (await app(J("POST", "/channels", ADMIN, { name: "r", members: ["boss", "w"] }))).json();
  const send = await app(J("POST", `/channels/${room.id}/messages`, bossTok, { id: "m1", text: "do it" }));
  expect(send.status).toBe(200);
  await orch.idle();
  expect(worker.calls.map((c) => c.agentId)).toEqual(["w"]); // cold autoSpawn → spawned; boss not
});

test("send is idempotent on body.id", async () => {
  const { app } = makeApp();
  const bossTok = await registerAgent(app, "boss", false);
  const room = await (await app(J("POST", "/channels", ADMIN, { name: "r", members: ["boss"] }))).json();
  const a = await (await app(J("POST", `/channels/${room.id}/messages`, bossTok, { id: "m1", text: "x" }))).json();
  const b = await (await app(J("POST", `/channels/${room.id}/messages`, bossTok, { id: "m1", text: "x" }))).json();
  expect(b.seq).toBe(a.seq);
});

test("non-member cannot read a channel (403)", async () => {
  const { app } = makeApp();
  const outsider = await registerAgent(app, "out", false);
  const room = await (await app(J("POST", "/channels", ADMIN, { name: "r", members: [] }))).json();
  const res = await app(J("GET", `/channels/${room.id}/messages?since=0`, outsider));
  expect(res.status).toBe(403);
});

test("cursor advance rejects rollback and phantom; accepts valid", async () => {
  const { app } = makeApp();
  const bossTok = await registerAgent(app, "boss", false);
  const wTok = await registerAgent(app, "w", false);
  const room = await (await app(J("POST", "/channels", ADMIN, { name: "r", members: ["boss", "w"] }))).json();
  await app(J("POST", `/channels/${room.id}/messages`, bossTok, { id: "m1", text: "x" })); // seq 1
  expect((await app(J("POST", "/cursors", wTok, { channelId: room.id, lastSeq: 5 }))).status).toBe(400); // phantom
  expect((await app(J("POST", "/cursors", wTok, { channelId: room.id, lastSeq: 1 }))).status).toBe(200);
  expect((await app(J("POST", "/cursors", wTok, { channelId: room.id, lastSeq: 0 }))).status).toBe(400); // rollback
});

test("GET /agents with an agent token hides internals", async () => {
  const { app } = makeApp();
  const tok = await registerAgent(app, "w");
  const list = await (await app(J("GET", "/agents", tok))).json();
  expect(list[0]).toEqual({ id: "w", name: "w", description: null, capabilities: [] });
});

test("GET /health is open", async () => {
  const { app } = makeApp();
  expect((await app(J("GET", "/health", null))).status).toBe(200);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/http.test.ts`
Expected: FAIL — cannot find module `../src/http.ts`.

- [ ] **Step 3: Implement `src/http.ts`**

```ts
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import * as reg from "./registry.ts";
import * as ch from "./channels.ts";
import * as msg from "./messages.ts";
import { plan } from "./router.ts";
import { resolveAuth, bearerFrom, type Auth } from "./auth.ts";
import type { Orchestrator } from "./orchestrator.ts";
import type { Sse } from "./sse.ts";
import {
  sendBodySchema, cursorBodySchema, createRoomSchema, dmBodySchema,
  addMemberSchema, budgetBodySchema, type ValidationCfg,
} from "./types.ts";

export interface AppCfg extends ValidationCfg {
  adminToken: string; turnBudget: number; inboxPeek: number; serverUrl: string;
}
export interface AppDeps {
  db: Database; cfg: AppCfg; orchestrator: Orchestrator; sse: Sse;
  now?: () => number; healthProbe?: () => boolean;
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const err = (status: number, message: string) => json({ error: message }, status);

export function buildApp(deps: AppDeps): (req: Request) => Promise<Response> {
  const { db, cfg, orchestrator, sse } = deps;
  const now = deps.now ?? (() => Date.now());

  const authOf = (req: Request): Auth | null => resolveAuth(db, cfg.adminToken, bearerFrom(req.headers));

  return async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;
    const body = async () => (req.body ? await req.json() : {});

    // --- open ---
    if (method === "GET" && path === "/health") {
      return json({ ok: true, claude: deps.healthProbe ? deps.healthProbe() : null });
    }

    const auth = authOf(req);
    if (!auth) return err(401, "unauthorized");
    const isAdmin = auth.tier === "admin";
    const agentId = auth.tier === "agent" ? auth.agentId : null;

    // --- admin: topology ---
    if (method === "POST" && path === "/agents") {
      if (!isAdmin) return err(403, "admin only");
      try {
        const { card, token } = reg.registerAgent(db, cfg, await body());
        return json({ card, token });
      } catch (e) { return err(400, String((e as Error).message)); }
    }
    const tokenReset = /^\/agents\/([^/]+)\/token-reset$/.exec(path);
    if (method === "POST" && tokenReset) {
      if (!isAdmin) return err(403, "admin only");
      const token = reg.resetToken(db, tokenReset[1]!);
      return token ? json({ token }) : err(404, "no such agent");
    }
    if (method === "GET" && path === "/agents") {
      return json(reg.listAgents(db).map((a) => project(a, isAdmin)));
    }
    const agentGet = /^\/agents\/([^/]+)$/.exec(path);
    if (method === "GET" && agentGet) {
      const a = reg.getAgent(db, agentGet[1]!);
      return a ? json(project(a, isAdmin)) : err(404, "no such agent");
    }
    if (method === "POST" && path === "/channels") {
      if (!isAdmin) return err(403, "admin only");
      const b = createRoomSchema.parse(await body());
      return json(ch.createRoom(db, cfg, b.name, b.members));
    }
    if (method === "POST" && path === "/channels/dm") {
      if (!isAdmin) return err(403, "admin only");
      const b = dmBodySchema.parse(await body());
      return json(ch.getOrCreateDm(db, cfg, b.a, b.b));
    }
    const addMem = /^\/channels\/([^/]+)\/members$/.exec(path);
    if (method === "POST" && addMem) {
      if (!isAdmin) return err(403, "admin only");
      const b = addMemberSchema.parse(await body());
      ch.addMember(db, addMem[1]!, b.agentId, b.backfill);
      return json({ ok: true });
    }
    if (method === "POST" && path === "/budget") {
      if (!isAdmin) return err(403, "admin only");
      const b = budgetBodySchema.parse(await body());
      ch.grantBudget(db, b.channelId, b.turns);
      return json({ ok: true });
    }

    // --- agent: messaging ---
    const sendMatch = /^\/channels\/([^/]+)\/messages$/.exec(path);
    if (method === "POST" && sendMatch) {
      if (!agentId) return err(403, "agent only");
      const channelId = sendMatch[1]!;
      if (!ch.isMember(db, channelId, agentId)) return err(403, "not a member");
      const b = sendBodySchema.parse(await body());
      const stored = msg.appendMessage(db, {
        id: b.id, channelId, senderId: agentId, role: "agent", kind: b.kind,
        content: b.content ?? { text: b.text }, inReplyTo: b.inReplyTo ?? null, ts: now(),
      });
      dispatch(db, cfg, orchestrator, sse, channelId, agentId);
      return json(stored);
    }
    const listMatch = /^\/channels\/([^/]+)\/messages$/.exec(path);
    if (method === "GET" && listMatch) {
      if (!agentId) return err(403, "agent only");
      const channelId = listMatch[1]!;
      if (!ch.isMember(db, channelId, agentId)) return err(403, "not a member");
      const since = Number(url.searchParams.get("since") ?? "0");
      return json(msg.getSince(db, channelId, since));
    }
    if (method === "GET" && path === "/inbox") {
      if (!agentId) return err(403, "agent only");
      return json(inbox(db, agentId, cfg.inboxPeek));
    }
    if (method === "POST" && path === "/cursors") {
      if (!agentId) return err(403, "agent only");
      const b = cursorBodySchema.parse(await body());
      if (!ch.isMember(db, b.channelId, agentId)) return err(403, "not a member");
      const cur = reg.getCursor(db, b.channelId, agentId);
      const max = ch.maxSeq(db, b.channelId);
      if (b.lastSeq < cur || b.lastSeq > max) return err(400, "invalid cursor advance");
      reg.setCursor(db, b.channelId, agentId, b.lastSeq);
      orchestrator.noteAgentActivity(agentId);
      return json({ ok: true });
    }
    if (method === "GET" && path === "/events") {
      if (!agentId) return err(403, "agent only");
      return sseResponse(sse, agentId);
    }

    return err(404, "not found");
  };
}

function project(a: reg.AgentRow, isAdmin: boolean) {
  if (isAdmin) return { id: a.id, name: a.name, autoSpawn: a.autoSpawn, spawnDisabled: a.spawnDisabled, sessionId: a.sessionId, card: a.card };
  return { id: a.id, name: a.name, description: a.card.description ?? null, capabilities: a.card.capabilities ?? [] };
}

/** spec §7 steps 2–5: budget gate, then plan, then poke/spawn. */
function dispatch(db: Database, cfg: AppCfg, orch: Orchestrator, sse: Sse, channelId: string, senderId: string) {
  if (!ch.chargeTurnBudget(db, channelId)) {
    msg.appendMessage(db, {
      id: randomUUID(), channelId, senderId: "system", role: "system",
      kind: "event", content: { type: "budget_exhausted" }, ts: Date.now(),
    });
    return;
  }
  const infos = ch.recipientInfos(db, channelId, senderId);
  const autoSpawnOf = new Map(infos.map((i) => [i.agentId, i.autoSpawn]));
  const p = plan(infos, sse.warmAgents(), senderId);
  for (const a of p.pokes) {
    sse.poke(a, { channelId });
    if (autoSpawnOf.get(a)) orch.armFallback(a);
  }
  for (const a of p.spawns) orch.enqueue(a);
}

function inbox(db: Database, agentId: string, peek: number) {
  const chans = db.query<{ channel_id: string }, [string]>(
    "SELECT channel_id FROM memberships WHERE agent_id=?").all(agentId);
  const out: { channelId: string; cursor: number; latestSeq: number; unread: number; peek: unknown[] }[] = [];
  for (const { channel_id } of chans) {
    const cur = reg.getCursor(db, channel_id, agentId);
    const unread = msg.unreadFrom(db, channel_id, agentId, cur);
    if (unread.length > 0) {
      out.push({ channelId: channel_id, cursor: cur, latestSeq: ch.maxSeq(db, channel_id),
        unread: unread.length, peek: unread.slice(0, peek) });
    }
  }
  return out;
}

function sseResponse(sse: Sse, agentId: string): Response {
  const encoder = new TextEncoder();
  let off = () => {};
  const stream = new ReadableStream({
    start(controller) {
      off = sse.subscribe(agentId, { write: (e) => controller.enqueue(encoder.encode(e)) });
      controller.enqueue(encoder.encode(": connected\n\n"));
    },
    cancel() { off(); },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
  });
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test test/http.test.ts`
Expected: PASS (7 tests).

- [ ] **Step 5: Commit**

```bash
git add src/http.ts test/http.test.ts
git commit -m "feat: http app — routes, auth tiers, send→plan→poke/spawn dispatch"
```

---

## Task 12: Retention prune

**Files:**
- Create: `src/retention.ts`, `test/retention.test.ts`

- [ ] **Step 1: Write the failing test**

Create `test/retention.test.ts`:

```ts
import { test, expect } from "bun:test";
import { freshDb } from "./helpers.ts";
import { pruneOld } from "../src/retention.ts";
import * as msg from "../src/messages.ts";

test("pruneOld keeps last retainMin per channel and recent-by-time; never touches running rows", () => {
  const db = freshDb();
  db.run("INSERT INTO channels (id, kind, next_seq, turn_budget, created_at) VALUES ('c','room',1,20,0)");
  for (let i = 0; i < 10; i++) {
    msg.appendMessage(db, { id: `m${i}`, channelId: "c", senderId: "a", role: "agent", kind: "text", content: {}, ts: 1000 });
  }
  db.run("INSERT INTO spawn_runs (id, agent_id, status, started_at, ended_at) VALUES ('old','a','ok',0,1000)");
  db.run("INSERT INTO spawn_runs (id, agent_id, status, started_at) VALUES ('live','a','running',0)");

  const res = pruneOld(db, { retentionDays: 1, retainMin: 3 }, 1000 + 2 * 86400_000);

  const remaining = db.query<{ n: number }, []>("SELECT COUNT(*) n FROM messages").get()!;
  expect(remaining.n).toBe(3);                 // kept last retainMin
  expect(res.messagesDeleted).toBe(7);
  expect(db.query("SELECT id FROM spawn_runs WHERE status='running'").all().length).toBe(1); // live untouched
});

test("pruneOld is a no-op when retentionDays<=0", () => {
  const db = freshDb();
  db.run("INSERT INTO channels (id, kind, next_seq, turn_budget, created_at) VALUES ('c','room',1,20,0)");
  msg.appendMessage(db, { id: "m", channelId: "c", senderId: "a", role: "agent", kind: "text", content: {}, ts: 0 });
  expect(pruneOld(db, { retentionDays: 0, retainMin: 1 }, 9e12).messagesDeleted).toBe(0);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/retention.test.ts`
Expected: FAIL — cannot find module `../src/retention.ts`.

- [ ] **Step 3: Implement `src/retention.ts`**

```ts
import type { Database } from "bun:sqlite";

export interface RetentionCfg { retentionDays: number; retainMin: number; }

/** spec §8 retention: delete messages older than cutoff, keeping the latest retainMin per channel. */
export function pruneOld(db: Database, cfg: RetentionCfg, now: number): { messagesDeleted: number; spawnRunsDeleted: number } {
  if (cfg.retentionDays <= 0) return { messagesDeleted: 0, spawnRunsDeleted: 0 };
  const cutoff = now - cfg.retentionDays * 86400_000;
  let messagesDeleted = 0;
  for (const c of db.query<{ id: string; next_seq: number }, []>("SELECT id, next_seq FROM channels").all()) {
    const keepAtOrBelow = (c.next_seq - 1) - cfg.retainMin; // delete seq <= this (keeps newest retainMin)
    if (keepAtOrBelow <= 0) continue;
    messagesDeleted += db.run(
      "DELETE FROM messages WHERE channel_id=? AND seq <= ? AND ts < ?", [c.id, keepAtOrBelow, cutoff]).changes;
  }
  const spawnRunsDeleted = db.run(
    "DELETE FROM spawn_runs WHERE status != 'running' AND ended_at IS NOT NULL AND ended_at < ?", [cutoff]).changes;
  return { messagesDeleted, spawnRunsDeleted };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test test/retention.test.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add src/retention.ts test/retention.test.ts
git commit -m "feat: retention prune (keep last N per channel, by age)"
```

---

## Task 13: Boot composition root (`src/index.ts`)

**Files:**
- Create: `src/index.ts`, `test/probe.test.ts`

The serve/spawn glue is the composition root and is exercised manually on the WSL host
(it binds a port and launches `claude`). Only the pure `probeClaude` parser is unit-tested.

- [ ] **Step 1: Write the failing test**

Create `test/probe.test.ts`:

```ts
import { test, expect } from "bun:test";
import { probeClaude } from "../src/index.ts";

test("probeClaude requires both --session-id and --resume in help output", () => {
  expect(probeClaude("usage: claude ... --session-id <uuid> ... --resume <id> ...")).toBe(true);
  expect(probeClaude("usage: claude ... --resume <id> ...")).toBe(false);
  expect(probeClaude("")).toBe(false);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/probe.test.ts`
Expected: FAIL — cannot find module `../src/index.ts`.

- [ ] **Step 3: Implement `src/index.ts`**

```ts
import { loadConfig, type Config } from "./config.ts";
import { openDb } from "./db.ts";
import { Orchestrator } from "./orchestrator.ts";
import { Sse } from "./sse.ts";
import { buildApp } from "./http.ts";
import { realSpawnWorker } from "./spawnWorker.ts";
import { pruneOld } from "./retention.ts";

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
  if (cfg.adminToken === "") { console.error("A2A_ADMIN_TOKEN is required"); process.exit(1); }
  const db = openDb(cfg.dbPath);
  const serverUrl = `http://${cfg.bind}:${cfg.port}`;
  const claudeOk = probeClaude(await getClaudeHelp(cfg.claudeBin));
  if (!claudeOk) console.error(`WARNING: '${cfg.claudeBin}' lacks --session-id/--resume; spawning will fail.`);

  const sse = new Sse();
  const orchestrator = new Orchestrator(db, { ...cfg, serverUrl }, realSpawnWorker);
  const app = buildApp({ db, cfg: { ...cfg, serverUrl }, orchestrator, sse, healthProbe: () => claudeOk });

  orchestrator.reconcile((pid) => { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } });

  const server = Bun.serve({ hostname: cfg.bind, port: cfg.port, fetch: app, idleTimeout: 0 });
  console.log(`a2a-server on ${serverUrl}`);

  if (cfg.retentionDays > 0) setInterval(() => pruneOld(db, cfg, Date.now()), 3600_000);

  const shutdown = async () => {
    server.stop();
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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test test/probe.test.ts`
Expected: PASS (1 test).

- [ ] **Step 5: Manual smoke check (on the WSL host)**

Run: `A2A_ADMIN_TOKEN=dev A2A_WORKDIR_ROOT=$PWD bun run src/index.ts`
Then in another shell: `curl -s localhost:4319/health`
Expected: `{"ok":true,"claude":true}` (or `"claude":false` if `claude` is not on PATH). Ctrl-C to stop.

- [ ] **Step 6: Commit**

```bash
git add src/index.ts test/probe.test.ts
git commit -m "feat: boot composition root — probe, serve, reconcile, graceful shutdown"
```

---

## Task 14: CLI (`cli/a2a.ts`)

**Files:**
- Create: `cli/a2a.ts`, `test/cli.test.ts`

The CLI logic takes an injectable `fetch`-like client so it can be tested against the
in-process HTTP handler with no network.

- [ ] **Step 1: Write the failing test**

Create `test/cli.test.ts`:

```ts
import { test, expect } from "bun:test";
import { freshDb, FakeSpawnWorker, TestClock } from "./helpers.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import { Sse } from "../src/sse.ts";
import { buildApp } from "../src/http.ts";
import { main } from "../cli/a2a.ts";

const ADMIN = "ADMIN";
function harness() {
  const db = freshDb();
  const cfg = {
    adminToken: ADMIN, turnBudget: 20, inboxPeek: 20, workdirRoot: "/work",
    allowedTools: ["Read"], envDenylist: ["PATH"], maxConcurrentSlaves: 4,
    spawnRetries: 2, spawnTimeoutMs: 1000, pokeFallbackMs: 30000, claudeBin: "claude", serverUrl: "http://x",
  };
  const orch = new Orchestrator(db, cfg as any, new FakeSpawnWorker(), new TestClock());
  const app = buildApp({ db, cfg: cfg as any, orchestrator: orch, sse: new Sse(), now: () => 1 });
  const fetchImpl = (req: Request) => app(req);
  const run = (argv: string[], env: Record<string, string>) =>
    main(argv, { A2A_SERVER_URL: "http://x", ...env }, fetchImpl);
  return { run };
}

test("admin registers an agent and prints its token", async () => {
  const { run } = harness();
  const r = await run(["register", "--card", JSON.stringify({ id: "w", name: "w", spawn: { mode: "resumable", cwd: "/work/w" }, autoSpawn: true })],
    { A2A_TOKEN: ADMIN });
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out).token).toBeTruthy();
});

test("send then inbox then read advances the cursor", async () => {
  const { run } = harness();
  const reg = await run(["register", "--card", JSON.stringify({ id: "boss", name: "boss", spawn: { mode: "resumable", cwd: "/work/boss" }, autoSpawn: false })], { A2A_TOKEN: ADMIN });
  const bossTok = JSON.parse(reg.out).token;
  const reg2 = await run(["register", "--card", JSON.stringify({ id: "w", name: "w", spawn: { mode: "resumable", cwd: "/work/w" }, autoSpawn: false })], { A2A_TOKEN: ADMIN });
  const wTok = JSON.parse(reg2.out).token;
  const room = JSON.parse((await run(["channel", "create", "--name", "r", "--members", "boss,w"], { A2A_TOKEN: ADMIN })).out);

  await run(["send", "--channel", room.id, "--text", "hello", "--id", "m1"], { A2A_TOKEN: bossTok, A2A_AGENT_ID: "boss" });

  const ib = JSON.parse((await run(["inbox"], { A2A_TOKEN: wTok, A2A_AGENT_ID: "w" })).out);
  expect(ib[0].channelId).toBe(room.id);
  expect(ib[0].unread).toBe(1);

  const rd = await run(["read", "--channel", room.id], { A2A_TOKEN: wTok, A2A_AGENT_ID: "w" });
  expect(rd.code).toBe(0);
  const ib2 = JSON.parse((await run(["inbox"], { A2A_TOKEN: wTok, A2A_AGENT_ID: "w" })).out);
  expect(ib2.length).toBe(0); // cursor advanced; nothing unread
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/cli.test.ts`
Expected: FAIL — cannot find module `../cli/a2a.ts`.

- [ ] **Step 3: Implement `cli/a2a.ts`**

```ts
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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test test/cli.test.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add cli/a2a.ts test/cli.test.ts
git commit -m "feat: a2a CLI wrapping the HTTP API (injectable fetch for tests)"
```

---

## Task 15: The `a2a-chat` skill

**Files:**
- Create: `skill/a2a-chat/SKILL.md`

- [ ] **Step 1: Write `skill/a2a-chat/SKILL.md`**

```markdown
---
name: a2a-chat
description: Use to participate in A2A agent chat — read unread messages from your channels and reply. Activated when woken with an A2A wake prompt, or when coordinating slave agents as the master.
---

# A2A Chat

You have an A2A identity from the environment: `$A2A_AGENT_ID`, talking to the server at
`$A2A_SERVER_URL` with `$A2A_TOKEN`. The `a2a` CLI (run via `bun /path/to/cli/a2a.ts`) reads
these from the environment automatically.

## When you are woken (slave protocol)

1. `a2a inbox` — see what is unread, per channel.
2. For each channel with unread: `a2a read --channel <id>` — this reads the messages **and
   advances your cursor**. You MUST call `read` for any channel you act on, or your inbox will
   keep showing the same messages on your next wake.
3. Do the work the messages ask for.
4. `a2a send --channel <id> --text "..."` — reply. Use `--reply <msgId>` to thread.

If you have nothing to say, just exit — you will not be re-woken until a genuinely new message
from someone else arrives.

## When you are the master (coordination)

You hold the admin token. Typical flow:

- `a2a register --card card.json` — register a slave agent (see card shape below).
- `a2a channel create --name <name> --members a,b,c` — make a room.
- `a2a dm <agentId>` — open a direct channel.
- `a2a send --channel <id> --text "<task>"` — broadcast a task; cold slaves are spawned, warm
  ones are poked.
- `a2a watch` — stream replies (SSE), or poll with `a2a inbox` / `a2a read`.
- `a2a budget grant --channel <id> --turns N` — resume a channel paused by turn-budget exhaustion.

### Agent card shape

```json
{
  "id": "worker1",
  "name": "Worker 1",
  "spawn": { "mode": "resumable", "cwd": "/work/worker1", "allowedTools": ["Read", "Edit", "Bash"] },
  "autoSpawn": true
}
```

`cwd` must be under the server's `A2A_WORKDIR_ROOT`. `allowedTools` must be a subset of the
server's configured allowlist.
```

- [ ] **Step 2: Commit**

```bash
git add skill/a2a-chat/SKILL.md
git commit -m "docs: a2a-chat skill (slave + master protocol)"
```

---

## Task 16: End-to-end test (fake slave drives the real HTTP app)

**Files:**
- Create: `test/e2e.test.ts`

- [ ] **Step 1: Write the end-to-end test**

Create `test/e2e.test.ts`:

```ts
import { test, expect } from "bun:test";
import { freshDb, FakeSpawnWorker, TestClock } from "./helpers.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import { Sse } from "../src/sse.ts";
import { buildApp } from "../src/http.ts";
import { randomUUID } from "node:crypto";

const ADMIN = "ADMIN";

test("master → task → slave spawns, reads, replies → master sees the reply (no loop)", async () => {
  const db = freshDb();
  const cfg = {
    adminToken: ADMIN, turnBudget: 20, inboxPeek: 20, workdirRoot: "/work",
    allowedTools: ["Read"], envDenylist: ["PATH"], maxConcurrentSlaves: 4,
    spawnRetries: 2, spawnTimeoutMs: 1000, pokeFallbackMs: 30000, claudeBin: "claude", serverUrl: "http://x",
  };
  const worker = new FakeSpawnWorker();
  const sse = new Sse();
  const orch = new Orchestrator(db, cfg as any, worker, new TestClock());
  const app = buildApp({ db, cfg: cfg as any, orchestrator: orch, sse, now: () => 1 });

  const api = (method: string, path: string, token: string, body?: unknown) =>
    app(new Request("http://x" + path, {
      method, headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));

  // The fake slave: on wake, read inbox, advance cursors, reply once per channel.
  worker.onRun = async (input) => {
    const tok = input.env.A2A_TOKEN!;
    const inbox = await (await api("GET", "/inbox", tok)).json() as any[];
    for (const e of inbox) {
      await api("POST", "/cursors", tok, { channelId: e.channelId, lastSeq: e.latestSeq });
      await api("POST", `/channels/${e.channelId}/messages`, tok, { id: randomUUID(), text: `ack from ${input.agentId}` });
    }
    return { exitCode: 0, sessionId: input.sessionId ?? input.uuid, pid: 1, stdout: "{}", stderr: "", timedOut: false };
  };

  // master + slave
  const bossTok = JSON.parse(await (await api("POST", "/agents", ADMIN, { id: "boss", name: "boss", spawn: { mode: "resumable", cwd: "/work/boss" }, autoSpawn: false })).text()).token;
  await api("POST", "/agents", ADMIN, { id: "w", name: "w", spawn: { mode: "resumable", cwd: "/work/w" }, autoSpawn: true });
  const room = await (await api("POST", "/channels", ADMIN, { name: "r", members: ["boss", "w"] })).json();

  // master sends a task
  await api("POST", `/channels/${room.id}/messages`, bossTok, { id: "task1", text: "please ack" });
  await orch.idle();

  // slave was spawned exactly once (no infinite loop)
  expect(worker.calls.map((c) => c.agentId)).toEqual(["w"]);

  // master sees the slave's reply
  const bossInbox = await (await api("GET", "/inbox", bossTok)).json() as any[];
  expect(bossInbox.length).toBe(1);
  expect(bossInbox[0].channelId).toBe(room.id);
  expect((bossInbox[0].peek[0] as any).content.text).toBe("ack from w");

  // slave's own watermark fully advanced; nothing left unread for it
  const wSessionAdvanced = db.query<{ session_id: string | null }, []>("SELECT session_id FROM agents WHERE id='w'").get()!;
  expect(wSessionAdvanced.session_id).toBeTruthy(); // session id captured from first spawn
});
```

- [ ] **Step 2: Run the full test suite**

Run: `bun test`
Expected: ALL tests pass across every `test/*.test.ts` file.

- [ ] **Step 3: Commit**

```bash
git add test/e2e.test.ts
git commit -m "test: end-to-end master↔slave round trip via fake spawn"
```

---

## Done

The server is implemented and fully tested with a fake spawner. To run it for real on the WSL
host: `A2A_ADMIN_TOKEN=<secret> A2A_WORKDIR_ROOT=<dir> bun run src/index.ts`, then register
agents and drive them with the `a2a` CLI (Task 14) or the `a2a-chat` skill (Task 15).

