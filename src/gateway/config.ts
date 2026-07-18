import { z } from "zod";
import type { ChannelRoute, GatewayConfig } from "./types.ts";

// room feeds squad's normalizeId/group name — enforce its pattern at config load, not at RPC time.
const Route = z.object({ room: z.string().regex(/^[a-z0-9_-]+$/), workdir: z.string().min(1) });
const Cfg = z.object({
  port: z.number().int().optional(),
  squadUrl: z.string().optional(),
  member: z.string().optional(),
  allowUsers: z.array(z.string()).optional(),
  channels: z.record(z.unknown()).optional(),
});

const expand = (p: string, home: string) => (p === "~" || p.startsWith("~/")) ? home + p.slice(1) : p;

/** Parse the gateway config file body. Invalid raw → safe empty config; invalid routes → dropped. */
export function parseGatewayConfig(raw: string | null, home: string): GatewayConfig {
  let j: unknown = {};
  if (raw !== null) { try { j = JSON.parse(raw); } catch { j = {}; } }
  const p = Cfg.safeParse(j);
  const c = p.success ? p.data : {};
  const channels: Record<string, ChannelRoute> = {};
  for (const [name, r] of Object.entries(c.channels ?? {})) {
    const v = Route.safeParse(r);
    if (v.success) channels[name] = { room: v.data.room, workdir: expand(v.data.workdir, home) };
  }
  return {
    port: c.port ?? 4321,
    squadUrl: c.squadUrl ?? "http://127.0.0.1:4319",
    // member is a squad id too — an invalid one would only surface as an opaque 401 at RPC time
    member: c.member && /^[a-z0-9_-]+$/.test(c.member) ? c.member : "yoo",
    allowUsers: c.allowUsers ?? [],
    channels,
  };
}

export function routeForChannel(cfg: GatewayConfig, channel: string): ChannelRoute | null {
  return cfg.channels[channel] ?? null;
}

/** Which mapped channel (if any) does a CC session with this cwd belong to? Exact match. */
export function channelForCwd(cfg: GatewayConfig, cwd: string): string | null {
  for (const [name, r] of Object.entries(cfg.channels)) if (r.workdir === cwd) return name;
  return null;
}
