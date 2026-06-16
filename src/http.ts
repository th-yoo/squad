import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import * as reg from "./registry.ts";
import * as ch from "./channels.ts";
import * as msg from "./messages.ts";
import { CrossChannelIdError } from "./messages.ts";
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
      let stored;
      try {
        stored = msg.appendMessage(db, {
          id: b.id, channelId, senderId: agentId, role: "agent", kind: b.kind,
          content: b.content ?? { text: b.text }, inReplyTo: b.inReplyTo ?? null, ts: now(),
        });
      } catch (e) {
        if (e instanceof CrossChannelIdError) return err(409, "message id already used in another channel");
        throw e;
      }
      dispatch(db, cfg, orchestrator, sse, channelId, agentId, now);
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
function dispatch(db: Database, cfg: AppCfg, orch: Orchestrator, sse: Sse, channelId: string, senderId: string, now: () => number) {
  if (!ch.chargeTurnBudget(db, channelId)) {
    msg.appendMessage(db, {
      id: randomUUID(), channelId, senderId: "system", role: "system",
      kind: "event", content: { type: "budget_exhausted" }, ts: now(),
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
