import { z } from "zod";

export type Role = "agent" | "system";
export type Kind = "text" | "task" | "result" | "event";

export interface Message {
  id: string; channelId: string; seq: number; senderId: string; ts: number;
  role: Role; kind: Kind; content: unknown; inReplyTo: string | null; meta?: unknown;
}
export interface NewMessage {
  id: string; channelId: string; senderId: string;
  role: Role; kind: Kind; content: unknown; inReplyTo?: string | null; ts: number;
}
export interface SpawnConfig {
  mode: "resumable"; cwd: string; model?: string; systemPromptAppend?: string;
  allowedTools?: string[]; env?: Record<string, string>; wakePrompt?: string;
}
export interface AgentCard {
  id: string; name: string; description?: string;
  spawn: SpawnConfig; autoSpawn: boolean; capabilities?: string[];
}

const ID_RE = /^[a-z0-9_-]+$/;
export function normalizeId(raw: string): string {
  const id = String(raw).toLowerCase();
  if (!ID_RE.test(id)) throw new Error(`invalid agent id: ${JSON.stringify(raw)}`);
  return id;
}

export interface ValidationCfg {
  workdirRoot: string; allowedTools: string[]; envDenylist: string[];
}

const CAP = 8000; // length cap for prompt strings

export function validateAgentCard(input: unknown, cfg: ValidationCfg): AgentCard {
  const schema = z.object({
    id: z.string(),
    name: z.string().min(1),
    description: z.string().max(2000).optional(),
    autoSpawn: z.boolean(),
    capabilities: z.array(z.string()).optional(),
    spawn: z.object({
      mode: z.literal("resumable"),
      cwd: z.string(),
      model: z.string().optional(),
      systemPromptAppend: z.string().max(CAP).optional(),
      wakePrompt: z.string().max(CAP).optional(),
      allowedTools: z.array(z.string()).optional(),
      env: z.record(z.string(), z.string().max(CAP)).optional(),
    }),
  });
  const c = schema.parse(input);
  const id = normalizeId(c.id);

  const root = cfg.workdirRoot.replace(/\/+$/, "");
  if (!c.spawn.cwd.startsWith("/") || !(c.spawn.cwd === root || c.spawn.cwd.startsWith(root + "/"))) {
    throw new Error(`spawn.cwd must be an absolute path under ${root}`);
  }
  if (c.spawn.env) {
    for (const k of Object.keys(c.spawn.env)) {
      if (cfg.envDenylist.includes(k) || k.startsWith("DYLD_") || k.startsWith("BUN_")) {
        throw new Error(`spawn.env key not allowed: ${k}`);
      }
    }
  }
  if (c.spawn.allowedTools) {
    for (const t of c.spawn.allowedTools) {
      if (!cfg.allowedTools.includes(t)) throw new Error(`allowedTools not permitted: ${t}`);
    }
  }
  return { ...c, id };
}

export const sendBodySchema = z.object({
  id: z.string().min(1),
  text: z.string().optional(),
  content: z.unknown().optional(),
  kind: z.enum(["text", "task", "result", "event"]).default("text"),
  inReplyTo: z.string().nullable().optional(),
}).refine((b) => b.text !== undefined || b.content !== undefined, {
  message: "either text or content is required",
});
export type SendBody = z.infer<typeof sendBodySchema>;

export const cursorBodySchema = z.object({
  channelId: z.string().min(1),
  lastSeq: z.number().int().nonnegative(),
});
export const createRoomSchema = z.object({
  name: z.string().min(1),
  members: z.array(z.string()).default([]),
});
export const dmBodySchema = z.object({ a: z.string().min(1), b: z.string().min(1) });
export const addMemberSchema = z.object({ agentId: z.string().min(1), backfill: z.boolean().default(false) });
export const budgetBodySchema = z.object({ channelId: z.string().min(1), turns: z.number().int().positive() });
