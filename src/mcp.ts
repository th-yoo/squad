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
