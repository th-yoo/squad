// MCP server adapter for squad — an SSE MCP server (legacy HTTP+SSE transport, per spec).
//   GET  /mcp/sse        → opens the SSE event stream; first event carries the POST endpoint.
//   POST /mcp/messages?sessionId=… → client→server JSON-RPC; responses come back over the SSE stream.
// A blocking tool (next_message) does NOT hold the POST open — its result is sent over the SSE
// stream when it resolves. Per-session: one BunSseTransport+Server per sessionId. Identity from the
// X-Squad-Agent header on the GET; sessionId→agentId map for the POSTs.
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
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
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
    next_message: ({ agentId, owner }: { agentId: string; owner?: string }) => new Promise<{ messages: unknown[] }>((resolve, reject) => {
      const pending = drainAll(agentId);
      if (pending.length) return resolve({ messages: pending });
      const ok = sse.parkWaiter(agentId, ({ channelId }) => resolve({ messages: drain(agentId, channelId) }), owner);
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
function buildMcpServer(tools: Tools, agentId: string, sessionId?: string): Server {
  const server = new Server({ name: "squad", version: "2.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOL_SCHEMAS as unknown as object[] }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params?.name as string;
    const a = (req.params?.arguments ?? {}) as Record<string, string>;
    // Anonymous session (no SQUAD_AGENT_ID): identity tools are inert — return a benign error VALUE
    // (resolved, NOT isError/throw) so claude neither hangs (next_message would park on "") nor enters
    // a tool-failed retry. Only the read-only `groups` stays callable.
    if (agentId === "" && name !== "groups") {
      return { content: [{ type: "text", text: JSON.stringify({ error: "no SQUAD_AGENT_ID — this session isn't a squad member" }) }] };
    }
    try {
      let result: unknown;
      switch (name) {
        case "next_message": result = await tools.next_message({ agentId, owner: sessionId }); break;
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

/** Minimal MCP HTTP+SSE server transport over Bun web streams (the SSE MCP the spec asks for). */
export class BunSseTransport implements Transport {
  sessionId = randomUUID();
  onmessage?: (m: JSONRPCMessage) => void;
  onclose?: () => void;
  onerror?: (e: Error) => void;
  onDisconnect?: () => void;           // session cleanup, set by mcpMount (onclose is taken by Server)
  readable: ReadableStream<Uint8Array>;
  private controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  private enc = new TextEncoder();
  private keepAlive: ReturnType<typeof setInterval> | null = null;
  constructor(endpointPath: string, keepAliveMs = 20000) {
    this.readable = new ReadableStream<Uint8Array>({
      start: (c) => {
        this.controller = c;
        // legacy SSE handshake: tell the client where to POST
        c.enqueue(this.enc.encode(`event: endpoint\ndata: ${endpointPath}?sessionId=${this.sessionId}\n\n`));
        // Periodic SSE comment so an idle stream is never dropped by a client/proxy read timeout.
        // A parked `next_message` sends no data for minutes; a silent drop orphans its waiter and the
        // member goes "offline" while still visually parked — see the long-park hang this fixes.
        if (keepAliveMs > 0) {
          this.keepAlive = setInterval(() => {
            try { c.enqueue(this.enc.encode(`: keep-alive\n\n`)); } catch { this.stopKeepAlive(); }
          }, keepAliveMs);
          this.keepAlive.unref?.();
        }
      },
      cancel: () => { this.stopKeepAlive(); this.onclose?.(); this.onDisconnect?.(); },
    });
  }
  private stopKeepAlive(): void { if (this.keepAlive) { clearInterval(this.keepAlive); this.keepAlive = null; } }
  async start(): Promise<void> {}
  async send(message: JSONRPCMessage): Promise<void> {
    this.controller?.enqueue(this.enc.encode(`event: message\ndata: ${JSON.stringify(message)}\n\n`));
  }
  async close(): Promise<void> { this.stopKeepAlive(); try { this.controller?.close(); } catch { /* already closed */ } this.onclose?.(); }
  /** Feed a client→server POST body into the protocol (responses go back over the SSE stream). */
  handlePost(body: string): void {
    try { this.onmessage?.(JSON.parse(body) as JSONRPCMessage); }
    catch (e) { this.onerror?.(e as Error); }
  }
}

const SSE_HEADERS = { "content-type": "text/event-stream", "cache-control": "no-cache", "connection": "keep-alive" };

/**
 * Returns the `/mcp/*` fetch handler for the daemon's Bun.serve — an SSE MCP server.
 * `GET /mcp/sse` opens a per-session stream (identity = X-Squad-Agent); `POST /mcp/messages?sessionId=…`
 * feeds JSON-RPC in, responses flow back over the stream. On disconnect the parked waiter is dropped.
 */
export function mcpMount(deps: ToolDeps): (req: Request) => Promise<Response> {
  const tools = makeTools(deps);
  const sessions = new Map<string, { transport: BunSseTransport; agentId: string }>();
  return async function handleMcp(req: Request): Promise<Response> {
    const url = new URL(req.url);

    if (req.method === "GET" && url.pathname === "/mcp/sse") {
      // Empty identity (account-wide MCP connecting in a normal session with no SQUAD_AGENT_ID) is NOT
      // rejected: open the stream as an anonymous session ("") so claude shows the server connected,
      // not failed. normalizeId throws on "" → only normalize a non-empty header; the identity tools
      // guard on "" (return a benign error value) so an anonymous session is inert, never hangs.
      const raw = req.headers.get("x-squad-agent")?.trim();
      const agentId = raw ? normalizeId(raw) : "";
      const transport = new BunSseTransport("/mcp/messages");
      transport.onDisconnect = () => { sessions.delete(transport.sessionId); deps.sse.dropWaiter(agentId, transport.sessionId); };
      sessions.set(transport.sessionId, { transport, agentId });
      await buildMcpServer(tools, agentId, transport.sessionId).connect(transport); // sets onmessage/onclose, calls start()
      return new Response(transport.readable, { headers: SSE_HEADERS });
    }

    if (req.method === "POST" && url.pathname === "/mcp/messages") {
      const sess = sessions.get(url.searchParams.get("sessionId") ?? "");
      if (!sess) return new Response("no such session", { status: 404 });
      sess.transport.handlePost(await req.text());
      return new Response("accepted", { status: 202 });
    }

    return new Response("not found", { status: 404 });
  };
}
