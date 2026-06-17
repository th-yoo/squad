// MCP server adapter for squad. Mount (Phase-0 decision, validated 2026-06-17):
//   SDK WebStandardStreamableHTTPServerTransport, per-session (one transport+server per
//   Mcp-Session-Id, in a Map), routed at /mcp inside the daemon's Bun.serve via
//   transport.handleRequest(req). Same port 4319. Identity from the X-Squad-Agent header,
//   captured at session create → sessionId→agentId map (Task 4).
//
// makeTools() are pure functions over the engine deps — every tool maps to an existing squad op
// on the same Database; no business logic is duplicated (send reuses dispatch()).
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { Sse } from "./sse.ts";
import type { Orchestrator } from "./orchestrator.ts";
import type { AppCfg } from "./http.ts";
import { dispatch } from "./dispatch.ts";
import * as ch from "./channels.ts";
import * as msg from "./messages.ts";
import * as reg from "./registry.ts";
import * as groups from "./groups.ts";
import { normalizeId } from "./types.ts";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

export interface ToolDeps { db: Database; cfg: AppCfg; sse: Sse; orch: Orchestrator; now: () => number; }

export function makeTools(d: ToolDeps) {
  const { db, cfg, sse, orch, now } = d;

  const memberChannels = (agentId: string): string[] =>
    db.query<{ channel_id: string }, [string]>("SELECT channel_id FROM memberships WHERE agent_id=?").all(agentId).map((r) => r.channel_id);

  // spec resolver body: consume unread for one channel, advancing BOTH cursor and delivered.
  const drain = (agentId: string, channelId: string) => {
    const cur = reg.getCursor(db, channelId, agentId);
    const unread = msg.unreadFrom(db, channelId, agentId, cur);
    const max = ch.maxSeq(db, channelId);
    reg.setCursor(db, channelId, agentId, max);
    reg.setDelivered(db, channelId, agentId, max);
    return unread;
  };
  const drainAll = (agentId: string) => memberChannels(agentId).flatMap((c) => drain(agentId, c));

  return {
    /** Blocks until a message arrives in any of the agent's groups, then returns + consumes it. */
    next_message: ({ agentId }: { agentId: string }) => new Promise<{ messages: unknown[] }>((resolve, reject) => {
      const pending = drainAll(agentId);
      if (pending.length) return resolve({ messages: pending });
      const ok = sse.parkWaiter(agentId, ({ channelId }) => resolve({ messages: drain(agentId, channelId) }));
      if (!ok) reject(new Error("already-parked"));
    }),

    /** Post a message; reuses dispatch() (budget → plan → resolveWaiter/poke/spawn). */
    send: ({ agentId, group, text }: { agentId: string; group: string; text: string }) => {
      const channelId = groups.resolveGroupId(db, group);
      if (!channelId) throw new Error("no such group");
      if (!ch.isMember(db, channelId, agentId)) throw new Error("not a member");
      const recips = ch.recipientInfos(db, channelId, agentId).map((i) => i.agentId);
      const warmBefore = sse.warmAgents();
      msg.appendMessage(db, { id: randomUUID(), channelId, senderId: agentId, role: "agent", kind: "text", content: { text }, ts: now() });
      dispatch(db, cfg, orch, sse, channelId, agentId, now);
      return { delivered: recips.map((to) => ({ to, status: warmBefore.has(to) ? "warm" : "offline" })) };
    },

    /** Non-blocking peek of unread per group (cursor watermark). */
    inbox: ({ agentId }: { agentId: string }) => {
      const out: Array<{ channelId: string; unread: number; peek: unknown[] }> = [];
      for (const c of memberChannels(agentId)) {
        const cur = reg.getCursor(db, c, agentId);
        const unread = msg.unreadFrom(db, c, agentId, cur);
        if (unread.length) out.push({ channelId: c, unread: unread.length, peek: unread.slice(0, cfg.inboxPeek) });
      }
      return { groups: out };
    },

    /** Register as a live member (autoSpawn=false) and join a group, atomically. */
    join: ({ agentId, group, cwd }: { agentId: string; group: string; cwd: string }) => {
      db.transaction(() => {
        reg.registerAgent(db, cfg, { id: agentId, name: agentId, autoSpawn: false, spawn: { mode: "resumable", cwd } });
        groups.createGroup(db, cfg, group, null);
        groups.joinGroup(db, group, agentId);
      })();
      return { joined: group };
    },

    groups: () => ({ groups: groups.listGroups(db) }),

    /** Explicit, user-confirmed Pattern-2 escalation. Never called automatically. */
    spawn_headless: ({ agentId }: { agentId: string }) => { orch.enqueue(agentId); return { spawning: agentId }; },
  };
}

const TOOL_SCHEMAS = [
  { name: "next_message", description: "Block until a message arrives in one of your groups; returns and consumes it. Loop on this.", inputSchema: { type: "object", properties: {} } },
  { name: "send", description: "Send a message into a group.", inputSchema: { type: "object", properties: { group: { type: "string" }, text: { type: "string" } }, required: ["group", "text"] } },
  { name: "inbox", description: "Non-blocking peek of unread per group.", inputSchema: { type: "object", properties: {} } },
  { name: "join", description: "Join a group as a live member.", inputSchema: { type: "object", properties: { group: { type: "string" }, cwd: { type: "string" } }, required: ["group"] } },
  { name: "groups", description: "List groups and members.", inputSchema: { type: "object", properties: {} } },
  { name: "spawn_headless", description: "Escalation: spawn a headless worker for an offline agent (user-confirmed).", inputSchema: { type: "object", properties: { agent: { type: "string" } }, required: ["agent"] } },
] as const;

type Tools = ReturnType<typeof makeTools>;

/** One SDK Server per session, with the connection's agent id bound into every tool call. */
function buildMcpServer(tools: Tools, agentId: string): Server {
  const server = new Server({ name: "squad", version: "2.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOL_SCHEMAS as unknown as object[] }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params?.name as string;
    const a = (req.params?.arguments ?? {}) as Record<string, string>;
    try {
      let result: unknown;
      switch (name) {
        case "next_message": result = await tools.next_message({ agentId }); break;
        case "send": result = tools.send({ agentId, group: a.group!, text: a.text! }); break;
        case "inbox": result = tools.inbox({ agentId }); break;
        case "join": result = tools.join({ agentId, group: a.group!, cwd: a.cwd ?? process.cwd() }); break;
        case "groups": result = tools.groups(); break;
        case "spawn_headless": result = tools.spawn_headless({ agentId: normalizeId(a.agent!) }); break;
        default: return { content: [{ type: "text", text: `unknown tool ${name}` }], isError: true };
      }
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (e) {
      return { content: [{ type: "text", text: String((e as Error).message) }], isError: true };
    }
  });
  return server;
}

/**
 * Returns a `/mcp` fetch handler for the daemon's Bun.serve. Per-session transports keyed by
 * Mcp-Session-Id; identity is the X-Squad-Agent header captured at session create. On session
 * close, the agent's parked next_message waiter is dropped (→ goes cold → no false warmth).
 */
export function mcpMount(deps: ToolDeps): (req: Request) => Promise<Response> {
  const tools = makeTools(deps);
  const sessions = new Map<string, { transport: WebStandardStreamableHTTPServerTransport; agentId: string }>();
  return async function handleMcp(req: Request): Promise<Response> {
    const sid = req.headers.get("mcp-session-id") ?? undefined;
    const existing = sid ? sessions.get(sid) : undefined;
    if (existing) return existing.transport.handleRequest(req);

    const raw = req.headers.get("x-squad-agent")?.trim();
    if (!raw) return new Response(JSON.stringify({ error: "missing X-Squad-Agent" }), { status: 401, headers: { "content-type": "application/json" } });
    const agentId = normalizeId(raw);
    const transport: WebStandardStreamableHTTPServerTransport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => { sessions.set(id, { transport, agentId }); },
      onsessionclosed: (id) => { sessions.delete(id); deps.sse.dropWaiter(agentId); },
    });
    await buildMcpServer(tools, agentId).connect(transport);
    return transport.handleRequest(req);
  };
}
