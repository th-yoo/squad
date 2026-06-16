import { openDb } from "../src/db.ts";
import type { Database } from "bun:sqlite";
import type { SpawnWorker, SpawnInput, SpawnResult } from "../src/spawnWorker.ts";

export function freshDb(): Database { return openDb(":memory:"); }

/** Deterministic, in-memory SpawnWorker. Records calls; lets tests script results. */
export class FakeSpawnWorker implements SpawnWorker {
  calls: SpawnInput[] = [];
  onRun: (input: SpawnInput) => Promise<SpawnResult> | SpawnResult = (i) => ({
    exitCode: 0, sessionId: i.sessionId ?? i.uuid, pid: 4242, stdout: "{}", stderr: "", timedOut: false,
  });
  async run(input: SpawnInput): Promise<SpawnResult> {
    this.calls.push(input);
    const res = await this.onRun(input);
    if (res.pid != null) input.onStart?.(res.pid); // exercise the two-phase pid path
    return res;
  }
}

import type { OrchestratorClock } from "../src/orchestrator.ts";

/** Deterministic clock: timers fire only when the test calls fire()/fireAll(). */
export class TestClock implements OrchestratorClock {
  t = 0;
  private timers = new Map<number, () => void>();
  private nextId = 1;
  now() { return this.t; }
  setTimer(fn: () => void, _ms: number): unknown { const id = this.nextId++; this.timers.set(id, fn); return id; }
  clearTimer(h: unknown): void { this.timers.delete(h as number); }
  pending(): number { return this.timers.size; }
  fireAll(): void { const snap = [...this.timers]; this.timers.clear(); for (const [, fn] of snap) fn(); }
}
