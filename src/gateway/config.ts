import { z } from "zod";
import type { ChannelRoute, GatewayConfig } from "./types.ts";

// room feeds squad's normalizeId/group name — enforce its pattern at config load, not at RPC time.
const Route = z.object({ room: z.string().regex(/^[a-z0-9_-]+$/), workdir: z.string().min(1) });

const expand = (p: string, home: string) => (p === "~" || p.startsWith("~/")) ? home + p.slice(1) : p;

/**
 * A project workdir derives its squad room and Slack channel by convention:
 *   ~/z2/meta-harness → room "meta-harness" → channel "cc-meta-harness".
 * basename is lowercased and non-[a-z0-9_-] runs collapse to '-' so room satisfies squad's id
 * pattern and channel satisfies Slack's naming rules. Returns null if nothing usable remains.
 */
export function deriveRoute(workdir: string, home: string): { channel: string; route: ChannelRoute } | null {
  // strip trailing slash so the stored workdir matches CC's cwd exactly (channelForCwd is exact-match)
  const abs = expand(workdir, home).replace(/\/+$/, "");
  const base = abs.split("/").pop() ?? "";
  // cap so `cc-<room>` stays within Slack's 80-char channel-name limit
  const room = base.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 77);
  if (!room) return null;
  return { channel: `cc-${room}`, route: { room, workdir: abs } };
}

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
  const projects = z.array(z.string()).safeParse((j as Record<string, unknown>).projects);

  const channels: Record<string, ChannelRoute> = {};
  // Explicit channels first (they win on name collision), then convention-derived projects.
  if (channelsObj.success) {
    for (const [name, r] of Object.entries(channelsObj.data)) {
      const v = Route.safeParse(r);
      if (v.success) channels[name] = { room: v.data.room, workdir: expand(v.data.workdir, home) };
    }
  }
  if (projects.success) {
    for (const workdir of projects.data) {
      const d = deriveRoute(workdir, home);
      if (!d) continue;
      if (channels[d.channel]) { console.error(`slack-gateway: ${workdir} derives #${d.channel}, already mapped — skipping`); continue; }
      channels[d.channel] = d.route;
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
