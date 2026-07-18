/** Slack-channel → squad-room/workdir binding (spec: config map). */
export interface ChannelRoute { room: string; workdir: string; }

export interface GatewayConfig {
  port: number;                              // hook listener (127.0.0.1 only)
  squadUrl: string;                          // squad daemon base URL
  member: string;                            // squad member id for inbound sends
  allowUsers: string[];                      // Slack user ids allowed to drive sessions; empty = deny all
  channels: Record<string, ChannelRoute>;    // slack channel NAME (no '#') → route
}

/** One renderable unit extracted from a transcript line. */
export type RenderAction =
  | { type: "text"; text: string }   // assistant prose — posted in full
  | { type: "tool"; line: string };  // one-liner, batched into a per-turn message
