import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { Sse } from "./sse.ts";
import type { AppCfg } from "./http.ts";
import * as ch from "./channels.ts";
import * as msg from "./messages.ts";
import { plan } from "./router.ts";

/**
 * spec §7.4 (pure-bus): budget gate → plan → resolveWaiter/poke. Extracted from http.ts so the MCP
 * `send` tool reuses the same logic. A WARM recipient with a parked `next_message` waiter is resolved
 * (delivered live); otherwise the legacy SSE poke fires. Offline (cold) recipients get nothing — their
 * order simply queues in `messages` until they reconnect and read/next_message. The daemon never spawns.
 */
export function dispatch(db: Database, cfg: AppCfg, sse: Sse, channelId: string, senderId: string, now: () => number) {
  if (!ch.chargeTurnBudget(db, channelId)) {
    msg.appendMessage(db, { id: randomUUID(), channelId, senderId: "system", role: "system", kind: "event", content: { type: "budget_exhausted" }, ts: now() });
    return;
  }
  const p = plan(ch.recipientInfos(db, channelId, senderId), sse.warmAgents(), senderId);
  for (const a of p.pokes) {
    if (!sse.resolveWaiter(a, { channelId })) sse.poke(a, { channelId });
  }
}
