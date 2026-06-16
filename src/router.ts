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
