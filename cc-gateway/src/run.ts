// Trimmed from src/pty.ts — the only symbol the vendored spawn.ts needs.
export type Run = (args: string[]) => { stdout: string; exitCode: number };
