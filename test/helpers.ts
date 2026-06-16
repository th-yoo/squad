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
