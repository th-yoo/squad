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
  if (typeof j !== "object" || j === null) j = {};

  // Validate each top-level field independently for per-field degradation.
  const port = z.number().int().safeParse((j as Record<string, unknown>).port);
  const squadUrl = z.string().safeParse((j as Record<string, unknown>).squadUrl);
  const member = z.string().safeParse((j as Record<string, unknown>).member);
  const allowUsers = z.array(z.string()).safeParse((j as Record<string, unknown>).allowUsers);
  const channelsObj = z.record(z.unknown()).safeParse((j as Record<string, unknown>).channels);

  const channels: Record<string, ChannelRoute> = {};
  if (channelsObj.success) {
    for (const [name, r] of Object.entries(channelsObj.data)) {
      const v = Route.safeParse(r);
      if (v.success) channels[name] = { room: v.data.room, workdir: expand(v.data.workdir, home) };
    }
  }

  return {
    port: port.success ? port.data : 4321,
    squadUrl: squadUrl.success ? squadUrl.data : "http://127.0.0.1:4319",
    // member is a squad id too — an invalid one would only surface as an opaque 401 at RPC time
    member: member.success && /^[a-z0-9_-]+$/.test(member.data) ? member.data : "yoo",
    allowUsers: allowUsers.success ? allowUsers.data : [],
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
