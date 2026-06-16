import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import * as reg from "./registry.ts";
import * as ch from "./channels.ts";
import * as groups from "./groups.ts";
import * as msg from "./messages.ts";
import { CrossChannelIdError } from "./messages.ts";
import { plan } from "./router.ts";
import { resolveAgent } from "./auth.ts";
import type { Orchestrator } from "./orchestrator.ts";
import type { Sse } from "./sse.ts";
import { sendBodySchema, type ValidationCfg } from "./types.ts";
import { z } from "zod";

export interface AppCfg extends ValidationCfg { turnBudget: number; inboxPeek: number; }
export interface AppDeps {
  db: Database; cfg: AppCfg; orchestrator: Orchestrator; sse: Sse;
  now?: () => number; healthProbe?: () => boolean;
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const err = (status: number, message: string) => json({ error: message }, status);

const groupCreateSchema = z.object({ name: z.string().min(1), master: z.boolean().default(false) });
const cursorSchema = z.object({ group: z.string().min(1), lastSeq: z.number().int().nonnegative() });

export function buildApp(deps: AppDeps): (req: Request) => Promise<Response> {
  const { db, cfg, orchestrator, sse } = deps;
  const now = deps.now ?? (() => Date.now());

  return async function handle(req: Request): Promise<Response> {
   try { // global guard: zod parse / invalid group name / etc. → 400, never an unhandled 500
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;
    const body = async () => (req.body ? await req.json() : {});

    if (method === "GET" && path === "/health") {
      return json({ ok: true, claude: deps.healthProbe ? deps.healthProbe() : null });
    }

    // Open registration (no identity required to create your own card).
    if (method === "POST" && path === "/agents") {
      try { const { card } = reg.registerAgent(db, cfg, await body()); return json({ card }); }
      catch (e) { return err(400, String((e as Error).message)); }
    }
    if (method === "GET" && path === "/agents") return json(reg.listAgents(db));

    // Everything else needs a self-asserted identity (trusted on localhost, spec §5).
    const me = resolveAgent(req.headers);
    if (!me) return err(401, "missing X-Squad-Agent identity");

    if (method === "POST" && path === "/groups") {
      const b = groupCreateSchema.parse(await body());
      const g = groups.createGroup(db, cfg, b.name, b.master ? me : null);
      // setMaster is order-independent: it updates master_id even if the group already existed
      // (e.g. a slave created it first with no master). joinGroup seats a non-master caller.
      if (b.master) groups.setMaster(db, b.name, me); else groups.joinGroup(db, b.name, me);
      return json(groups.getGroup(db, b.name) ?? g);
    }
    if (method === "GET" && path === "/groups") return json(groups.listGroups(db));

    const joinMatch = /^\/groups\/([^/]+)\/join$/.exec(path);
    if (method === "POST" && joinMatch) {
      if (!groups.resolveGroupId(db, joinMatch[1]!)) return err(404, "no such group");
      groups.joinGroup(db, joinMatch[1]!, me);
      return json({ ok: true });
    }

    const sendMatch = /^\/groups\/([^/]+)\/messages$/.exec(path);
    if (method === "POST" && sendMatch) {
      const channelId = groups.resolveGroupId(db, sendMatch[1]!);
      if (!channelId) return err(404, "no such group");
      if (!ch.isMember(db, channelId, me)) return err(403, "not a member");
      const sb = sendBodySchema.parse(await body());
      try {
        const stored = msg.appendMessage(db, {
          id: sb.id, channelId, senderId: me, role: "agent", kind: sb.kind,
          content: sb.content ?? { text: sb.text }, inReplyTo: sb.inReplyTo ?? null, ts: now(),
        });
        dispatch(db, cfg, orchestrator, sse, channelId, me, now);
        return json(stored);
      } catch (e) {
        if (e instanceof CrossChannelIdError) return err(409, "message id already used in another channel");
        throw e;
      }
    }
    if (method === "GET" && sendMatch) {
      const channelId = groups.resolveGroupId(db, sendMatch[1]!);
      if (!channelId) return err(404, "no such group");
      if (!ch.isMember(db, channelId, me)) return err(403, "not a member");
      return json(msg.getSince(db, channelId, Number(url.searchParams.get("since") ?? "0")));
    }

    if (method === "GET" && path === "/inbox") return json(inbox(db, me, cfg.inboxPeek));

    if (method === "POST" && path === "/cursors") {
      const b = cursorSchema.parse(await body());
      const channelId = groups.resolveGroupId(db, b.group);
      if (!channelId) return err(404, "no such group");
      if (!ch.isMember(db, channelId, me)) return err(403, "not a member");
      const cur = reg.getCursor(db, channelId, me);
      const max = ch.maxSeq(db, channelId);
      if (b.lastSeq < cur || b.lastSeq > max) return err(400, "invalid cursor advance");
      reg.setCursor(db, channelId, me, b.lastSeq);
      orchestrator.noteAgentActivity(me);
      return json({ ok: true });
    }

    if (method === "GET" && path === "/events") return sseResponse(sse, me);

    return err(404, "not found");
   } catch (e) {
    if (e instanceof CrossChannelIdError) return err(409, "message id already used in another channel");
    return err(400, String((e as Error).message));
   }
  };
}

/** spec §7.4 + §7 steps 2–5: budget gate, then plan, then poke/spawn. */
function dispatch(db: Database, cfg: AppCfg, orch: Orchestrator, sse: Sse, channelId: string, senderId: string, now: () => number) {
  if (!ch.chargeTurnBudget(db, channelId)) {
    msg.appendMessage(db, { id: randomUUID(), channelId, senderId: "system", role: "system", kind: "event", content: { type: "budget_exhausted" }, ts: now() });
    return;
  }
  const infos = ch.recipientInfos(db, channelId, senderId);
  const autoSpawnOf = new Map(infos.map((i) => [i.agentId, i.autoSpawn]));
  const p = plan(infos, sse.warmAgents(), senderId);
  for (const a of p.pokes) { sse.poke(a, { channelId }); if (autoSpawnOf.get(a)) orch.armFallback(a); }
  for (const a of p.spawns) orch.enqueue(a);
}

function inbox(db: Database, agentId: string, peek: number) {
  const chans = db.query<{ channel_id: string }, [string]>("SELECT channel_id FROM memberships WHERE agent_id=?").all(agentId);
  const out: Array<{ group: string | null; channelId: string; cursor: number; latestSeq: number; unread: number; peek: unknown[] }> = [];
  for (const { channel_id } of chans) {
    const cur = reg.getCursor(db, channel_id, agentId);
    const unread = msg.unreadFrom(db, channel_id, agentId, cur);
    if (unread.length > 0) {
      const gn = db.query<{ group_name: string | null }, [string]>("SELECT group_name FROM channels WHERE id=?").get(channel_id)?.group_name ?? null;
      out.push({ group: gn, channelId: channel_id, cursor: cur, latestSeq: ch.maxSeq(db, channel_id), unread: unread.length, peek: unread.slice(0, peek) });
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
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" } });
}
