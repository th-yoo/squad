import type { Database } from "bun:sqlite";
import { verifyToken } from "./registry.ts";

export type Auth = { tier: "admin" } | { tier: "agent"; agentId: string };

export function bearerFrom(headers: Headers): string | null {
  const h = headers.get("authorization");
  if (!h) return null;
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1]! : null;
}

/** spec §3: admin = matches non-empty A2A_ADMIN_TOKEN; else per-agent token; else null. */
export function resolveAuth(db: Database, adminToken: string, bearer: string | null): Auth | null {
  if (!bearer) return null;
  if (adminToken !== "" && bearer === adminToken) return { tier: "admin" };
  const agentId = verifyToken(db, bearer);
  return agentId ? { tier: "agent", agentId } : null;
}
