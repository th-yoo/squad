/**
 * Thin client of the squad daemon's PUBLIC HTTP API — the gateway's only doorway into squad.
 * Identity rides in params as `as` (localhost trust), exactly like cli/squad.ts.
 */
export type FetchLike = (req: Request) => Promise<Response>;

export interface SquadClient {
  ensureSeat(room: string): Promise<void>;
  send(room: string, text: string): Promise<void>;
  joinPane(room: string, agent: string, pane: string, socket: string | null): Promise<void>;
  hasPaneMember(room: string): Promise<boolean>;
}

export function makeSquadClient(base: string, member: string, fetchImpl: FetchLike = (r) => fetch(r)): SquadClient {
  const rpc = async (method: string, params: Record<string, unknown>, as: string): Promise<unknown> => {
    const r = await fetchImpl(new Request(`${base}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: 1, method, params: { ...params, as } }),
    }));
    const j = (await r.json()) as { result?: unknown; error?: { message?: string } };
    if (j.error) throw new Error(`${method}: ${j.error.message ?? JSON.stringify(j.error)}`);
    return j.result;
  };
  return {
    // room.join is create-or-join and idempotent on cursors; pane=null = seat without a pane.
    ensureSeat: async (room) => { await rpc("room.join", { room, pane: null }, member); },
    send: async (room, text) => { await rpc("msg.send", { room, text }, member); },
    joinPane: async (room, agent, pane, socket) => { await rpc("room.join", { room, pane, socket, kind: "claude" }, agent); },
    hasPaneMember: async (room) => {
      const r = await fetchImpl(new Request(`${base}/groups/${encodeURIComponent(room)}/members`));
      if (!r.ok) return false;
      const members = (await r.json()) as Array<{ pane: string | null; status: string }>;
      return members.some((m) => m.pane !== null && m.status === "online");
    },
  };
}
