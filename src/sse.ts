export interface SseSink { write(event: string): void; }

export class Sse {
  private conns = new Map<string, Set<SseSink>>();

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

  isWarm(agentId: string): boolean { return this.conns.has(agentId); }
  warmAgents(): Set<string> { return new Set(this.conns.keys()); }
}
