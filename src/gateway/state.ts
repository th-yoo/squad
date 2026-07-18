import { z } from "zod";

const Binding = z.object({
  channel: z.string(),
  transcriptPath: z.string(),
  offset: z.number().int().nonnegative(),
  toolLines: z.array(z.string()),
  toolMsgTs: z.string().nullable(),
});
export type SessionBinding = z.infer<typeof Binding>;
// lastSession: room → the id of its most recent CC session, so a spawn after a restart can
// `--resume` it (auto-continue) instead of starting a fresh conversation.
// autoApprove: channel → skip the 🔐 Slack approval and allow tools immediately (per-channel `!auto`).
// dmThreads: assistant-thread key ("imChannel:threadTs") → its selected room, so a DM thread's
//   `!use` target (hybrid-routing fallback) survives a restart.
const DmThread = z.object({ imChannel: z.string(), threadTs: z.string(), room: z.string() });
export type DmThread = z.infer<typeof DmThread>;
export interface GatewayState {
  bindings: Record<string, SessionBinding>;
  lastSession: Record<string, string>;
  autoApprove: Record<string, boolean>;
  dmThreads: Record<string, DmThread>;
}

/** Corrupt state must never brick the gateway — transcripts are the source of truth anyway. */
export function parseState(raw: string | null): GatewayState {
  const empty = (): GatewayState => ({ bindings: {}, lastSession: {}, autoApprove: {}, dmThreads: {} });
  if (!raw) return empty();
  let j: unknown;
  try { j = JSON.parse(raw); } catch { return empty(); }
  const last = z.record(z.string()).safeParse((j as any)?.lastSession);
  const lastSession = last.success ? last.data : {};
  const auto = z.record(z.boolean()).safeParse((j as any)?.autoApprove);
  const autoApprove = auto.success ? auto.data : {};
  const dm = z.record(DmThread).safeParse((j as any)?.dmThreads);
  const dmThreads = dm.success ? dm.data : {};
  const p = z.object({ bindings: z.record(Binding) }).safeParse(j);
  if (p.success) return { bindings: p.data.bindings, lastSession, autoApprove, dmThreads };
  // salvage per-binding: keep the valid ones, drop the rest
  const rawB = (j as any)?.bindings;
  const bindings: Record<string, SessionBinding> = {};
  if (rawB && typeof rawB === "object" && !Array.isArray(rawB))
    for (const [k, v] of Object.entries(rawB)) {
      const b = Binding.safeParse(v);
      if (b.success) bindings[k] = b.data;
    }
  return { bindings, lastSession, autoApprove, dmThreads };
}

export function serializeState(s: GatewayState): string {
  return JSON.stringify(s, null, 2);
}
