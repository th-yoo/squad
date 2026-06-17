export interface SpawnInput {
  agentId: string; sessionId: string | null; uuid: string;
  prompt: string; cwd: string; env: Record<string, string>; model?: string;
  allowedTools?: string[]; systemPromptAppend?: string; timeoutMs: number; claudeBin: string;
  onStart?: (pid: number) => void;
  permissionMode?: string;
}
export interface SpawnResult {
  exitCode: number; sessionId: string | null; pid: number | null;
  stdout: string; stderr: string; timedOut: boolean;
}
export interface SpawnWorker { run(input: SpawnInput): Promise<SpawnResult>; }

/** Build the claude argv (spec §6, §7.1). First spawn sets the session id; later resumes it. */
export function buildArgv(i: SpawnInput): string[] {
  const argv = [i.claudeBin, "--output-format", "json"];
  if (i.sessionId) argv.push("--resume", i.sessionId);
  else argv.push("--session-id", i.uuid);
  if (i.model) argv.push("--model", i.model);
  // Always grant the scoped ability to call the `squad` CLI (and nothing else by default),
  // so a headless slave can talk to the server without a blanket permission bypass (spec §8).
  const tools = ["Bash(squad:*)", ...(i.allowedTools ?? [])];
  argv.push("--allowedTools", tools.join(","));
  if (i.permissionMode) argv.push("--permission-mode", i.permissionMode);
  if (i.systemPromptAppend) argv.push("--append-system-prompt", i.systemPromptAppend);
  argv.push("-p", i.prompt);
  return argv;
}

/** Parse the session_id from `claude --output-format json` stdout; null if absent. */
export function parseSessionId(stdout: string): string | null {
  try {
    const j = JSON.parse(stdout);
    return (j.session_id ?? j.sessionId ?? null) as string | null;
  } catch { return null; }
}

export const realSpawnWorker: SpawnWorker = {
  async run(i: SpawnInput): Promise<SpawnResult> {
    const argv = buildArgv(i);
    const proc = Bun.spawn(argv, {
      cwd: i.cwd,
      env: { ...process.env, ...i.env },
      stdout: "pipe", stderr: "pipe",
    });
    const pid = proc.pid;
    i.onStart?.(pid);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { proc.kill(); } catch {} }, i.timeoutMs);
    try {
      const exitCode = await proc.exited;
      clearTimeout(timer);
      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      return { exitCode, sessionId: parseSessionId(stdout), pid, stdout, stderr, timedOut };
    } catch (e) {
      clearTimeout(timer);
      return { exitCode: -1, sessionId: null, pid, stdout: "", stderr: String(e), timedOut };
    }
  },
};
