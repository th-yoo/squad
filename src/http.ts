import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import * as reg from "./registry.ts";
import * as ch from "./channels.ts";
import * as groups from "./groups.ts";
import * as msg from "./messages.ts";
import { CrossChannelIdError } from "./messages.ts";
import { deliverRoom } from "./deliver.ts";
import { acpHandshake, acpPrompt, type FetchLike } from "./acp.ts";
import { normalizeId } from "./types.ts";
import { z } from "zod";

export interface AppCfg { inboxPeek: number; }
export interface AppDeps { db: Database; cfg: AppCfg; now?: () => number; fetchImpl?: FetchLike; }

// Onboarding prelude sent to a freshly-handshaked goose-acp session (push-aware; identity + reply rule).
const acpOnboarding = (id: string, room: string): string =>
  `You are squad member "${id}" in room "${room}". You RECEIVE messages by push — squad delivers them to ` +
  `you and a turn runs automatically; do NOT poll. First, run: export SQUAD_AGENT_ID=${id}  (so your ` +
  `identity resolves). To post to the room, run from your shell: squad msg send ${room} "<text>" --as ${id}  ` +
  `— no backticks or $(...) in <text> (your shell would run them). Keep messages short.`;

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const err = (status: number, message: string) => json({ error: message }, status);
// self-asserted identity (localhost trust), normalized to match stored ids; null if absent/invalid.
const identity = (raw: string | null | undefined): string | null => {
  if (!raw) return null;
  try { return normalizeId(raw); } catch { return null; }
};

// JSON-RPC param schemas (mutations go through POST /rpc).
const P = {
  "agent.register": z.object({ id: z.string(), name: z.string().min(1), description: z.string().optional() }),
  "agent.rename": z.object({ to: z.string().min(1) }),
  "room.create": z.object({ room: z.string().min(1) }),
  "room.join": z.object({ room: z.string().min(1), pane: z.string().nullable().optional(), socket: z.string().nullable().optional(), kind: z.enum(["claude", "goose", "goose-acp"]).optional(), endpoint: z.string().url().optional(), cwd: z.string().optional() }),
  "room.delete": z.object({ room: z.string().min(1) }),
  "member.add": z.object({ room: z.string().min(1), agent: z.string().min(1) }),
  "member.remove": z.object({ room: z.string().min(1), agent: z.string().min(1) }),
  "msg.send": z.object({ room: z.string().min(1), text: z.string(), to: z.array(z.string()).optional() }),
  "cursor.advance": z.object({ room: z.string().min(1), seq: z.number().int().nonnegative() }),
};

export function buildApp(deps: AppDeps): (req: Request) => Promise<Response> {
  const { db, cfg } = deps;
  const now = deps.now ?? (() => Date.now());
  const acpFetch: FetchLike = deps.fetchImpl ?? fetch; // injectable for tests; real goose serve in prod

  return async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;

    try {
      // ---- public reads (curl-debuggable; no identity) ----
      if (method === "GET" && path === "/health") return json({ ok: true });
      if (method === "GET" && path === "/whoami") {
        const id = ch.agentForPane(db, url.searchParams.get("pane") ?? "");
        return id ? json({ id }) : err(404, "no agent registered for that pane");
      }
      if (method === "GET" && path === "/agents") return json(reg.listAgents(db));
      if (method === "GET" && path === "/groups") return json(groups.listGroups(db));

      const msgsMatch = /^\/groups\/([^/]+)\/messages$/.exec(path);
      if (method === "GET" && msgsMatch) {
        const channelId = groups.resolveGroupId(db, msgsMatch[1]!);
        if (!channelId) return err(404, "no such group");
        return json(msg.getSince(db, channelId, Number(url.searchParams.get("since") ?? "0")));
      }
      const membersMatch = /^\/groups\/([^/]+)\/members$/.exec(path);
      if (method === "GET" && membersMatch) {
        const channelId = groups.resolveGroupId(db, membersMatch[1]!);
        if (!channelId) return err(404, "no such group");
        return json(ch.recipientInfos(db, channelId, ""));
      }
      const roomMatch = /^\/groups\/([^/]+)$/.exec(path);
      if (method === "GET" && roomMatch) {
        const g = groups.getGroup(db, roomMatch[1]!);
        if (!g) return err(404, "no such group");
        return json({ name: g.name, members: ch.recipients(db, g.channelId), messageCount: ch.maxSeq(db, g.channelId) });
      }

      // ---- per-agent read ----
      if (method === "GET" && path === "/inbox") {
        const me = identity(url.searchParams.get("agent"));
        if (!me) return err(401, "missing ?agent= identity");
        return json(inbox(db, me, cfg.inboxPeek));
      }

      // ---- JSON-RPC mutations ----
      if (method === "POST" && path === "/rpc") {
        const b = (await req.json()) as { id?: unknown; method?: string; params?: unknown };
        const rpcId = b.id ?? null;
        const ok = (result: unknown) => json({ id: rpcId, result });
        const rerr = (code: number, message: string) => json({ id: rpcId, error: { code, message } });
        const m = b.method ?? "";
        const params = b.params ?? {};
        try {
          // agent.register is the one identity-free method (you create your own card).
          if (m === "agent.register") {
            const p = P["agent.register"].parse(params);
            return ok(reg.registerAgent(db, p));
          }

          const me = identity((params as { as?: string }).as);
          if (!me) return rerr(401, "missing 'as' identity");

          switch (m) {
            case "room.create": {
              const p = P["room.create"].parse(params);
              const g = groups.createGroup(db, p.room);
              reg.registerAgent(db, { id: me, name: me });
              ch.addMember(db, g.channelId, me, false);
              return ok(g);
            }
            case "room.join": {
              const p = P["room.join"].parse(params);
              const g = groups.createGroup(db, p.room); // create-or-join
              if (p.kind === "goose-acp") {
                // ACP member: handshake a goose serve FIRST so a failure leaves no orphan member.
                if (!p.endpoint) return rerr(400, "goose-acp join requires endpoint (the goose serve base URL)");
                const ids = await acpHandshake(p.endpoint, p.cwd ?? ".", acpFetch);
                if (!ids) return rerr(503, `goose serve not reachable at ${p.endpoint}`);
                reg.registerAgent(db, { id: me, name: me });
                ch.addMember(db, g.channelId, me, false);
                ch.setMembershipAcp(db, g.channelId, me, p.endpoint, ids.connId, ids.sessionId);
                await acpPrompt(p.endpoint, ids.connId, ids.sessionId, acpOnboarding(me, p.room), acpFetch); // onboarding (best-effort)
                return ok({ joined: p.room, kind: "goose-acp", sessionId: ids.sessionId });
              }
              reg.registerAgent(db, { id: me, name: me });
              ch.addMember(db, g.channelId, me, false);
              ch.setMembershipPane(db, g.channelId, me, p.pane ?? null, p.socket ?? null, p.kind ?? "claude");
              return ok({ joined: p.room });
            }
            case "msg.send": {
              const p = P["msg.send"].parse(params);
              const channelId = groups.resolveGroupId(db, p.room);
              if (!channelId) return rerr(404, "no such group");
              if (!ch.isMember(db, channelId, me)) return rerr(403, "not a member");
              const stored = msg.appendMessage(db, {
                id: randomUUID(), channelId, senderId: me, role: "agent", kind: "text",
                content: { text: p.text }, inReplyTo: null, to: p.to, ts: now(),
              });
              deliverRoom(db, channelId, me);
              return ok(stored);
            }
            case "room.delete": {
              const p = P["room.delete"].parse(params);
              const channelId = groups.resolveGroupId(db, p.room);
              if (!channelId) return rerr(404, "no such group");
              if (!ch.isMember(db, channelId, me)) return rerr(403, "not a member");
              return ok({ deleted: p.room, members: groups.deleteGroup(db, p.room) });
            }
            case "member.add": {
              const p = P["member.add"].parse(params);
              const channelId = groups.resolveGroupId(db, p.room);
              if (!channelId) return rerr(404, "no such group");
              if (!ch.isMember(db, channelId, me)) return rerr(403, "not a member");
              ch.addMember(db, channelId, p.agent, false);
              return ok({ added: normalizeId(p.agent), room: p.room });
            }
            case "member.remove": {
              const p = P["member.remove"].parse(params);
              const channelId = groups.resolveGroupId(db, p.room);
              if (!channelId) return rerr(404, "no such group");
              if (!ch.isMember(db, channelId, me)) return rerr(403, "not a member");
              const target = normalizeId(p.agent);
              ch.removeMember(db, channelId, target);
              return ok({ removed: target, room: p.room });
            }
            case "agent.rename": {
              const p = P["agent.rename"].parse(params);
              reg.renameAgent(db, me, p.to);
              return ok({ from: me, to: normalizeId(p.to) });
            }
            case "cursor.advance": {
              const p = P["cursor.advance"].parse(params);
              const channelId = groups.resolveGroupId(db, p.room);
              if (!channelId) return rerr(404, "no such group");
              if (!ch.isMember(db, channelId, me)) return rerr(403, "not a member");
              const cur = reg.getCursor(db, channelId, me);
              const max = ch.maxSeq(db, channelId);
              if (p.seq < cur || p.seq > max) return rerr(400, "invalid cursor advance");
              reg.setCursor(db, channelId, me, p.seq);
              return ok({ ok: true });
            }
            default:
              return rerr(404, `unknown method: ${m}`);
          }
        } catch (e) {
          if (e instanceof CrossChannelIdError) return rerr(409, "message id already used in another channel");
          return rerr(400, String((e as Error).message));
        }
      }

      return err(404, "not found");
    } catch (e) {
      if (e instanceof CrossChannelIdError) return err(409, "message id already used in another channel");
      return err(400, String((e as Error).message));
    }
  };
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
