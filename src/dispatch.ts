import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { Orchestrator } from "./orchestrator.ts";
import type { Sse } from "./sse.ts";
import type { AppCfg } from "./http.ts";
import * as ch from "./channels.ts";
import * as msg from "./messages.ts";
import { plan } from "./router.ts";

/**
 * spec §7.4: budget gate → plan → poke/spawn. Extracted from http.ts so the MCP `send`
 * tool reuses the same logic. A WARM recipient with a parked `next_message` waiter is
 * resolved (delivered live); otherwise the legacy SSE poke fires. armFallback stays gated
 * on autoSpawn (live members are autoSpawn=false → never armed).
 */
export function dispatch(db: Database, cfg: AppCfg, orch: Orchestrator, sse: Sse, channelId: string, senderId: string, now: () => number) {
  if (!ch.chargeTurnBudget(db, channelId)) {
    msg.appendMessage(db, { id: randomUUID(), channelId, senderId: "system", role: "system", kind: "event", content: { type: "budget_exhausted" }, ts: now() });
    return;
  }
  const infos = ch.recipientInfos(db, channelId, senderId);
  const autoSpawnOf = new Map(infos.map((i) => [i.agentId, i.autoSpawn]));
  const p = plan(infos, sse.warmAgents(), senderId);
  for (const a of p.pokes) {
    if (!sse.resolveWaiter(a, { channelId })) sse.poke(a, { channelId });
    if (autoSpawnOf.get(a)) orch.armFallback(a);
  }
  for (const a of p.spawns) orch.enqueue(a);
}
