import type { ChannelRoute, GatewayConfig } from "./types.ts";

/** A configured project as (channel name + its route). `cfg.channels` keys on the channel name, so
 *  this pairs the two back up for room-first lookups (DM routing doesn't start from a channel). */
export interface RoomRoute { channel: string; route: ChannelRoute; }

/** Where a room's turn output + working indicator go. `channel` = the #cc-<room> surface (reaction
 *  indicator); `dm` = the assistant thread (setStatus indicator). */
export type Dest =
  | { kind: "channel"; channel: string }
  | { kind: "dm"; imChannel: string; threadTs: string };

export function listRooms(cfg: GatewayConfig): RoomRoute[] {
  return Object.entries(cfg.channels).map(([channel, route]) => ({ channel, route }));
}

export function routeForRoom(cfg: GatewayConfig, room: string): RoomRoute | null {
  for (const [channel, route] of Object.entries(cfg.channels)) if (route.room === room) return { channel, route };
  return null;
}

/**
 * Hybrid DM routing: resolve an assistant message to a project, in order —
 *   1) the channel the user is viewing (thread-context), if it maps to a project,
 *   2) the thread's selected current room (`!use <room>`),
 *   3) the config default (first configured project).
 * Returns null only when no projects are configured.
 */
export function resolveAssistantRoom(
  cfg: GatewayConfig,
  opts: { contextChannelName?: string; selectedRoom?: string },
): RoomRoute | null {
  const ctx = opts.contextChannelName;
  if (ctx && cfg.channels[ctx]) return { channel: ctx, route: cfg.channels[ctx] };
  if (opts.selectedRoom) { const r = routeForRoom(cfg, opts.selectedRoom); if (r) return r; }
  return listRooms(cfg)[0] ?? null;
}
