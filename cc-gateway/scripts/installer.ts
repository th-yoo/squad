#!/usr/bin/env bun
// cc-gateway installer/uninstaller. TUI by default; headless via flags.
//   bun scripts/installer.ts             interactive TUI
//   bun scripts/installer.ts --status    print current state
//   bun scripts/installer.ts --install-all | --uninstall-all
// Every mutated file gets a timestamped .bak next to it first.
import { existsSync, readFileSync, writeFileSync, copyFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  hasApproveHook, withApproveHook, withoutApproveHook,
  hasPluginLink, withPluginLink, withoutPluginLink, renderPlist,
} from "../src/install-steps.ts";

const HOME = process.env.HOME ?? homedir();
const REPO = resolve(dirname(new URL(import.meta.url).pathname), "..");
const UID = process.getuid?.() ?? Number(spawnSync("id", ["-u"]).stdout.toString().trim());
const PLIST = `${HOME}/Library/LaunchAgents/com.squad.ccacp.plist`;
const SETTINGS = `${HOME}/.claude/settings.json`;
const OC_CONFIG = `${HOME}/.openclaw-ccacp/openclaw.json`;
const HOOK_SCRIPT = `${REPO}/hooks/acp-approve.sh`;

const sh = (cmd: string, args: string[]) => spawnSync(cmd, args, { encoding: "utf8" });
const readJson = (p: string): any => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };
const writeJsonWithBackup = (p: string, v: any) => {
  if (existsSync(p)) copyFileSync(p, `${p}.bak-ccacp-${Date.now()}`);
  writeFileSync(p, JSON.stringify(v, null, 2) + "\n");
};
const serviceLoaded = () => sh("launchctl", ["print", `gui/${UID}/com.squad.ccacp`]).status === 0;
const ccPanes = () => (sh("tmux", ["ls"]).stdout ?? "").split("\n").filter((l) => l.startsWith("cc_")).map((l) => l.split(":")[0]!);

interface Item { key: string; label: string; installed(): boolean; install(): string; uninstall(): string; }

const items: Item[] = [
  {
    key: "service", label: "launchd service (com.squad.ccacp — gateway on :19789)",
    installed: () => existsSync(PLIST) && serviceLoaded(),
    install() {
      writeFileSync(PLIST, renderPlist(REPO, HOME));
      if (serviceLoaded()) sh("launchctl", ["kickstart", "-k", `gui/${UID}/com.squad.ccacp`]);
      else {
        const r = sh("launchctl", ["bootstrap", `gui/${UID}`, PLIST]);
        if (r.status !== 0) return `bootstrap failed: ${(r.stderr || r.stdout).trim()}`;
      }
      return "service loaded";
    },
    uninstall() {
      if (serviceLoaded()) sh("launchctl", ["bootout", `gui/${UID}/com.squad.ccacp`]);
      if (existsSync(PLIST)) rmSync(PLIST);
      return "service stopped + plist removed";
    },
  },
  {
    key: "hook", label: "!auto approve hook (~/.claude/settings.json PreToolUse)",
    installed: () => hasApproveHook(readJson(SETTINGS), HOOK_SCRIPT),
    install() {
      const s = readJson(SETTINGS); if (s === null) return `cannot parse ${SETTINGS}`;
      writeJsonWithBackup(SETTINGS, withApproveHook(s, HOOK_SCRIPT));
      return "hook added (takes effect for newly spawned claude panes)";
    },
    uninstall() {
      const s = readJson(SETTINGS); if (s === null) return `cannot parse ${SETTINGS}`;
      writeJsonWithBackup(SETTINGS, withoutApproveHook(s, HOOK_SCRIPT));
      return "hook removed";
    },
  },
  {
    key: "plugin", label: "openclaw plugin link (~/.openclaw-ccacp plugins.load.paths)",
    installed: () => hasPluginLink(readJson(OC_CONFIG), REPO),
    install() {
      const c = readJson(OC_CONFIG); if (c === null) return `cannot parse ${OC_CONFIG}`;
      writeJsonWithBackup(OC_CONFIG, withPluginLink(c, REPO));
      if (serviceLoaded()) { sh("launchctl", ["kickstart", "-k", `gui/${UID}/com.squad.ccacp`]); return "plugin linked, gateway restarted"; }
      return "plugin linked";
    },
    uninstall() {
      const c = readJson(OC_CONFIG); if (c === null) return `cannot parse ${OC_CONFIG}`;
      writeJsonWithBackup(OC_CONFIG, withoutPluginLink(c, REPO));
      if (serviceLoaded()) { sh("launchctl", ["kickstart", "-k", `gui/${UID}/com.squad.ccacp`]); return "plugin unlinked, gateway restarted"; }
      return "plugin unlinked";
    },
  },
  {
    key: "panes", label: "cc_* tmux claude panes (spawned sessions)",
    installed: () => ccPanes().length > 0,
    install: () => "panes are spawned on demand by the gateway — nothing to install",
    uninstall() {
      const panes = ccPanes();
      for (const p of panes) sh("tmux", ["kill-session", "-t", `=${p}`]);
      return panes.length ? `killed ${panes.length} pane(s)` : "no panes running";
    },
  },
];

// ---------- headless ----------
const mark = (on: boolean) => (on ? "\x1b[32m●\x1b[0m" : "\x1b[90m○\x1b[0m");
const printStatus = () => { for (const it of items) console.log(` ${mark(it.installed())} ${it.label}`); };

const argv = process.argv.slice(2);
if (argv.includes("--status")) { printStatus(); process.exit(0); }
if (argv.includes("--install-all") || argv.includes("--uninstall-all")) {
  const installing = argv.includes("--install-all");
  for (const it of items) {
    if (installing && it.key === "panes") continue;
    if (installing === it.installed()) { console.log(` = ${it.label}`); continue; }
    console.log(` ${installing ? "+" : "-"} ${it.label}: ${installing ? it.install() : it.uninstall()}`);
  }
  printStatus(); process.exit(0);
}

// ---------- TUI ----------
if (!process.stdin.isTTY) { console.error("no TTY — use --status / --install-all / --uninstall-all"); process.exit(1); }
let cursor = 0;
const desired: boolean[] = items.map((it) => it.installed());
let notes: string[] = items.map(() => "");
let flash = "";

const draw = () => {
  const lines = [
    "\x1b[1mcc-gateway installer\x1b[0m  (↑/↓ move · space toggle · i all-on · u all-off · enter apply · q quit)", "",
  ];
  items.forEach((it, i) => {
    const cur = it.installed();
    const pending = desired[i] !== cur ? (desired[i] ? " \x1b[33m→ install\x1b[0m" : " \x1b[33m→ remove\x1b[0m") : "";
    lines.push(`${i === cursor ? "\x1b[36m▸\x1b[0m" : " "} ${mark(cur)} ${it.label}${pending}${notes[i] ? `\n     \x1b[90m${notes[i]}\x1b[0m` : ""}`);
  });
  lines.push("", flash ? `\x1b[35m${flash}\x1b[0m` : "");
  process.stdout.write("\x1b[2J\x1b[H" + lines.join("\n") + "\n");
};

const apply = () => {
  notes = items.map(() => "");
  items.forEach((it, i) => {
    const cur = it.installed();
    if (desired[i] === cur) return;
    notes[i] = desired[i] ? it.install() : it.uninstall();
    desired[i] = it.installed();
  });
  flash = "applied — statuses re-read";
};

process.stdin.setRawMode(true); process.stdin.resume(); process.stdin.setEncoding("utf8");
draw();
process.stdin.on("data", (k: string) => {
  flash = "";
  if (k === "q" || k === "\x03") { process.stdout.write("\x1b[2J\x1b[H"); process.exit(0); }
  else if (k === "\x1b[A" || k === "k") cursor = (cursor + items.length - 1) % items.length;
  else if (k === "\x1b[B" || k === "j") cursor = (cursor + 1) % items.length;
  else if (k === " ") desired[cursor] = !desired[cursor];
  else if (k === "i") desired.forEach((_, i) => { if (items[i]!.key !== "panes") desired[i] = true; });
  else if (k === "u") desired.forEach((_, i) => { desired[i] = false; });
  else if (k === "\r") apply();
  draw();
});
