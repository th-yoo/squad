import { z } from "zod";

export type Role = "agent" | "system";
export type Kind = "text" | "task" | "result" | "event";
// How a pane member's TUI is read by the readiness gate (see src/pty.ts GATE). Both are tmux panes
// delivered by send-keys; they differ only in idle/busy markers.
export type MemberKind = "claude" | "goose";

export interface Message {
  id: string; channelId: string; seq: number; senderId: string; ts: number;
  role: Role; kind: Kind; content: unknown; inReplyTo: string | null;
  to?: string[] | null; meta?: unknown;
}
export interface NewMessage {
  id: string; channelId: string; senderId: string;
  role: Role; kind: Kind; content: unknown; inReplyTo?: string | null; ts: number;
  to?: string[]; // optional recipient subset; absent/empty = broadcast to the whole room
}

export interface AgentCard { id: string; name: string; description?: string; }

const ID_RE = /^[a-z0-9_-]+$/;
export function normalizeId(raw: string): string {
  const id = String(raw).toLowerCase();
  if (!ID_RE.test(id)) throw new Error(`invalid agent id: ${JSON.stringify(raw)}`);
  return id;
}

/** A squad agent card is just an identity now — role-play lives in the agent's prompt, not here. */
export function validateAgentCard(input: unknown): AgentCard {
  const c = z.object({
    id: z.string(),
    name: z.string().min(1),
    description: z.string().max(2000).optional(),
  }).parse(input);
  return { ...c, id: normalizeId(c.id) };
}
