import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

export type Mode = "auto" | "normal";
export const modeDir = (stateDir: string) => join(stateDir, "acp-tmux", "modes");
const fileFor = (stateDir: string, sessionKey: string) =>
  join(modeDir(stateDir), createHash("sha1").update(sessionKey).digest("hex") + ".mode");

export function writeMode(stateDir: string, sessionKey: string, mode: Mode): void {
  mkdirSync(modeDir(stateDir), { recursive: true });
  writeFileSync(fileFor(stateDir, sessionKey), mode, "utf8");
}
export function readMode(stateDir: string, sessionKey: string): Mode {
  try { return readFileSync(fileFor(stateDir, sessionKey), "utf8").trim() === "auto" ? "auto" : "normal"; }
  catch { return "normal"; }
}
