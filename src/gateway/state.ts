import { z } from "zod";

const Binding = z.object({
  channel: z.string(),
  transcriptPath: z.string(),
  offset: z.number().int().nonnegative(),
  toolLines: z.array(z.string()),
  toolMsgTs: z.string().nullable(),
});
export type SessionBinding = z.infer<typeof Binding>;
export interface GatewayState { bindings: Record<string, SessionBinding>; }

/** Corrupt state must never brick the gateway — transcripts are the source of truth anyway. */
export function parseState(raw: string | null): GatewayState {
  if (!raw) return { bindings: {} };
  let j: unknown;
  try { j = JSON.parse(raw); } catch { return { bindings: {} }; }
  const p = z.object({ bindings: z.record(Binding) }).safeParse(j);
  if (p.success) return { bindings: p.data.bindings };
  // salvage per-binding: keep the valid ones, drop the rest
  const rawB = (j as any)?.bindings;
  const bindings: Record<string, SessionBinding> = {};
  if (rawB && typeof rawB === "object" && !Array.isArray(rawB))
    for (const [k, v] of Object.entries(rawB)) {
      const b = Binding.safeParse(v);
      if (b.success) bindings[k] = b.data;
    }
  return { bindings };
}

export function serializeState(s: GatewayState): string {
  return JSON.stringify(s, null, 2);
}
