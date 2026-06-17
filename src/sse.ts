export interface SseSink { write(event: string): void; }

export type Waiter = (payload: { channelId: string }) => void;

export class Sse {
  private conns = new Map<string, Set<SseSink>>();
  // MCP `next_message` parked calls: one waiter per agent. A parked waiter counts as warm,
  // so `router.plan()` pokes it (resolve) instead of spawning a headless duplicate.
  private waiters = new Map<string, Waiter>();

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

  /** Park a `next_message` waiter for an agent. Returns false if one is already parked. */
  parkWaiter(agentId: string, resolve: Waiter): boolean {
    if (this.waiters.has(agentId)) return false;
    this.waiters.set(agentId, resolve);
    return true;
  }
  /** Resolve & clear a parked waiter. Returns false if none parked (caller falls back to poke). */
  resolveWaiter(agentId: string, payload: { channelId: string }): boolean {
    const r = this.waiters.get(agentId);
    if (!r) return false;
    this.waiters.delete(agentId);
    try { r(payload); } catch { /* dead waiter */ }
    return true;
  }
  /** Drop a parked waiter without resolving (on MCP disconnect). */
  dropWaiter(agentId: string): void { this.waiters.delete(agentId); }

  isWarm(agentId: string): boolean { return this.conns.has(agentId) || this.waiters.has(agentId); }
  warmAgents(): Set<string> { return new Set([...this.conns.keys(), ...this.waiters.keys()]); }
}
