import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import * as reg from "./registry.ts";
import * as ch from "./channels.ts";
import * as msg from "./messages.ts";
import type { SpawnWorker, SpawnInput } from "./spawnWorker.ts";

export interface OrchestratorCfg {
  maxConcurrentSlaves: number; spawnRetries: number; spawnTimeoutMs: number;
  pokeFallbackMs: number; claudeBin: string; serverUrl: string;
  permissionMode?: string;
}
export interface OrchestratorClock {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(t: unknown): void;
}
const realClock: OrchestratorClock = {
  now: () => Date.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
};

class SkipSpawn extends Error {}

export function defaultWakePrompt(agentId: string): string {
  return `You are Squad agent ${agentId}. New activity arrived in your groups. ` +
    `Run \`squad inbox\` to see unread (it lists each group by name). For each group with unread, run ` +
    `\`squad read --group <name>\` (reads AND advances your cursor), do the work, then ` +
    `\`squad send --group <name> --text "..."\` to reply/report. If you command a sub-group, refine ` +
    `the order and \`squad send --group <your-subgroup> --text "..."\` to forward it down.`;
}

export class Orchestrator {
  private queue: string[] = [];
  private running = new Set<string>();
  private retries = new Map<string, number>();
  private fallbacks = new Map<string, unknown>();
  private idleWaiters: (() => void)[] = [];

  constructor(
    private db: Database,
    private cfg: OrchestratorCfg,
    private worker: SpawnWorker,
    private clock: OrchestratorClock = realClock,
  ) {}

  // --- spawn condition (spec §7.2 canonical) ---
  private memberChannels(agentId: string): string[] {
    return this.db.query<{ channel_id: string }, [string]>(
      "SELECT channel_id FROM memberships WHERE agent_id=?").all(agentId).map((r) => r.channel_id);
  }
  private wakeSet(agentId: string): Record<string, number> {
    const out: Record<string, number> = {};
    for (const c of this.memberChannels(agentId)) {
      const delivered = reg.getDelivered(this.db, c, agentId);
      if (msg.unreadFrom(this.db, c, agentId, delivered).length > 0) out[c] = ch.maxSeq(this.db, c);
    }
    return out;
  }
  private spawnable(agentId: string): boolean {
    const a = reg.getAgent(this.db, agentId);
    if (!a || !a.autoSpawn || a.spawnDisabled) return false;
    return Object.keys(this.wakeSet(agentId)).length > 0;
  }

  // --- public surface ---
  enqueue(agentId: string): void {
    if (this.running.has(agentId) || this.queue.includes(agentId)) return; // dedup (spec §7.1)
    this.queue.push(agentId);
    this.pump();
  }
  armFallback(agentId: string): void {
    if (this.fallbacks.has(agentId)) return; // coalesce (spec §7.3)
    const t = this.clock.setTimer(() => {
      this.fallbacks.delete(agentId);
      if (this.spawnable(agentId)) this.enqueue(agentId);
    }, this.cfg.pokeFallbackMs);
    this.fallbacks.set(agentId, t);
  }
  noteAgentActivity(agentId: string): void {
    const t = this.fallbacks.get(agentId);
    if (t !== undefined) { this.clock.clearTimer(t); this.fallbacks.delete(agentId); }
  }
  /** Drop all in-memory tracking for an agent (on member/room removal). `running` is intentionally
   *  left — an in-flight spawn finishes harmlessly (spawnable() is false once memberships are gone). */
  forget(agentId: string): void {
    const i = this.queue.indexOf(agentId);
    if (i >= 0) this.queue.splice(i, 1);
    const t = this.fallbacks.get(agentId);
    if (t !== undefined) { this.clock.clearTimer(t); this.fallbacks.delete(agentId); }
    this.retries.delete(agentId);
  }
  idle(): Promise<void> {
    if (this.running.size === 0 && this.queue.length === 0) return Promise.resolve();
    return new Promise((res) => this.idleWaiters.push(res));
  }

  // spec §8 boot reconciliation
  reconcile(killPid: (pid: number) => void): void {
    const rows = this.db.query<{ id: string; pid: number | null }, []>(
      "SELECT id, pid FROM spawn_runs WHERE status='running'").all();
    for (const r of rows) {
      if (r.pid != null) { try { killPid(r.pid); } catch { /* best-effort */ } }
      this.db.run("UPDATE spawn_runs SET status='crashed', ended_at=? WHERE id=?", [this.clock.now(), r.id]);
    }
    for (const a of reg.listAgents(this.db)) if (this.spawnable(a.id)) this.enqueue(a.id);
  }

  // --- internals ---
  private pump(): void {
    while (this.running.size < this.cfg.maxConcurrentSlaves && this.queue.length > 0) {
      const agentId = this.queue.shift()!;
      this.running.add(agentId);
      void this.spawnOne(agentId).then((ran) => ran, () => false).then((ran) => {
        this.running.delete(agentId);
        // Re-enqueue ONLY if we actually ran the worker this round (drain-on-exit AND retry,
        // spec §7.2). A dropped spawn (no-work or single-flight lock held by an orphan/another
        // process) returns ran=false → no re-enqueue, so it cannot livelock; an orphan row is
        // cleared later by reconcile() (spec §8). The agent has just left the running set, so a
        // direct push is race-free.
        if (ran && this.spawnable(agentId)) this.queue.push(agentId);
        this.pump();
        this.maybeIdle();
      });
    }
    this.maybeIdle();
  }
  private maybeIdle(): void {
    if (this.running.size === 0 && this.queue.length === 0) {
      const ws = this.idleWaiters.splice(0); for (const w of ws) w();
    }
  }

  /** Returns true iff the worker was actually run (so pump may re-enqueue for drain/retry). */
  private async spawnOne(agentId: string): Promise<boolean> {
    const a = reg.getAgent(this.db, agentId);
    if (!a) return false;

    // Acquire single-flight lock + snapshot wake-set atomically (spec §7.1).
    const runId = randomUUID();
    let wake: Record<string, number>;
    try {
      wake = this.db.transaction(() => {
        const w = this.wakeSet(agentId);
        if (Object.keys(w).length === 0) throw new SkipSpawn();
        this.db.run(
          "INSERT INTO spawn_runs (id, agent_id, pid, wake_set_json, started_at, status) VALUES (?, ?, NULL, ?, ?, 'running')",
          [runId, agentId, JSON.stringify(w), this.clock.now()]);
        return w;
      })();
    } catch (e) {
      // SkipSpawn (no work) OR unique-index violation (already running → orphan/other process).
      // Either way we did NOT run the worker → return false so pump does not re-enqueue.
      return false;
    }

    const sessionId = reg.getSessionId(this.db, agentId);
    const token = reg.resetToken(this.db, agentId) ?? "";  // fresh per-spawn token (we store only the hash)
    const input: SpawnInput = {
      agentId, sessionId, uuid: randomUUID(),
      prompt: a.card.spawn.wakePrompt ?? defaultWakePrompt(agentId),
      cwd: a.card.spawn.cwd, model: a.card.spawn.model,
      allowedTools: a.card.spawn.allowedTools, systemPromptAppend: a.card.spawn.systemPromptAppend,
      env: {
        ...(a.card.spawn.env ?? {}),
        SQUAD_SERVER_URL: this.cfg.serverUrl, SQUAD_AGENT_ID: agentId, SQUAD_TOKEN: token,
      },
      timeoutMs: this.cfg.spawnTimeoutMs, claudeBin: this.cfg.claudeBin,
      permissionMode: this.cfg.permissionMode,
      onStart: (pid) => this.db.run("UPDATE spawn_runs SET pid=? WHERE id=?", [pid, runId]),
    };

    const res = await this.worker.run(input);
    const ok = res.exitCode === 0 && !res.timedOut;
    this.db.run("UPDATE spawn_runs SET ended_at=?, exit_code=?, status=? WHERE id=?",
      [this.clock.now(), res.exitCode, ok ? "ok" : (res.timedOut ? "timeout" : "fail"), runId]);

    if (ok) {
      if (!sessionId && res.sessionId) reg.setSessionId(this.db, agentId, res.sessionId);
      for (const [c, seq] of Object.entries(wake)) reg.setDelivered(this.db, c, agentId, seq); // commit watermark
      this.retries.set(agentId, 0);
    } else {
      const n = (this.retries.get(agentId) ?? 0) + 1;
      this.retries.set(agentId, n);
      if (n > this.cfg.spawnRetries) {
        reg.setSpawnDisabled(this.db, agentId, true);
        this.retries.set(agentId, 0);
        this.systemNote(agentId, `agent ${agentId} disabled after ${n} failed spawns`);
      }
    }
    // Re-enqueue is decided by pump() (which gates on this `true` return), AFTER this agent
    // leaves the running set — so drain/retry are not swallowed by enqueue dedup.
    return true;
  }

  private systemNote(agentId: string, text: string): void {
    for (const c of this.memberChannels(agentId)) {
      msg.appendMessage(this.db, {
        id: randomUUID(), channelId: c, senderId: "system", role: "system",
        kind: "event", content: { type: "spawn_failed", text }, ts: this.clock.now(),
      });
    }
  }
}
