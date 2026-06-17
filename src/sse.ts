export interface SseSink { write(event: string): void; }

export type Waiter = (payload: { channelId: string }) => void;
type Parked = { owner?: string; resolve: Waiter };

export class Sse {
  private conns = new Map<string, Set<SseSink>>();
  // MCP `next_message` parked calls: one waiter per agent. A parked waiter counts as warm,
  // so `router.plan()` pokes it (resolve) instead of spawning a headless duplicate.
  // `owner` is the SSE session that parked it, so a stale stream's teardown can't drop a newer one.
  private waiters = new Map<string, Parked>();

  subscribe(agentId: string, sink: SseSink): () => void {
    let set = this.conns.get(agentId);
    if (!set) { set = new Set(); this.conns.set(agentId, set); }
    set.add(sink);
    return () => {
      const s = this.conns.get(agentId);
      if (!s) return;
      s.delete(sink);
      if (s.size === 0) this.conns.delete(agentId);
    };
  }

  poke(agentId: string, payload: unknown): void {
    const set = this.conns.get(agentId);
    if (!set) return;
    const event = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const sink of set) { try { sink.write(event); } catch { /* drop dead sink */ } }
  }

  /** Park a `next_message` waiter for an agent. Returns false if one is already parked.
   *  `owner` identifies the SSE session that parked it (used to scope dropWaiter). */
  parkWaiter(agentId: string, resolve: Waiter, owner?: string): boolean {
    if (this.waiters.has(agentId)) return false;
    this.waiters.set(agentId, { owner, resolve });
    return true;
  }
  /** Resolve & clear a parked waiter. Returns false if none parked (caller falls back to poke). */
  resolveWaiter(agentId: string, payload: { channelId: string }): boolean {
    const w = this.waiters.get(agentId);
    if (!w) return false;
    this.waiters.delete(agentId);
    try { w.resolve(payload); } catch { /* dead waiter */ }
    return true;
  }
  /** Drop a parked waiter without resolving (on MCP disconnect). With `owner`, only drops when it
   *  matches the parked owner — so a stale/reconnected stream's teardown can't nuke a newer waiter. */
  dropWaiter(agentId: string, owner?: string): void {
    const w = this.waiters.get(agentId);
    if (!w) return;
    if (owner !== undefined && w.owner !== undefined && w.owner !== owner) return;
    this.waiters.delete(agentId);
  }

  isWarm(agentId: string): boolean { return this.conns.has(agentId) || this.waiters.has(agentId); }
  warmAgents(): Set<string> { return new Set([...this.conns.keys(), ...this.waiters.keys()]); }
}
