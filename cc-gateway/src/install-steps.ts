// Pure config transforms for the installer — no I/O so every branch is unit-testable.
// Side effects (fs writes, launchctl) live in scripts/installer.ts.

export const APPROVE_HOOK_MATCHER = "Bash|Edit|MultiEdit|Write|NotebookEdit";

const isApproveHookEntry = (h: any, hookScript: string): boolean =>
  typeof h?.command === "string" && h.command.includes(hookScript);

/** ~/.claude/settings.json: is the acp-approve PreToolUse hook present? */
export function hasApproveHook(settings: any, hookScript: string): boolean {
  for (const group of settings?.hooks?.PreToolUse ?? [])
    if ((group?.hooks ?? []).some((h: any) => isApproveHookEntry(h, hookScript))) return true;
  return false;
}

/** Add the approve hook (idempotent). Appends to an existing matcher group when one matches. */
export function withApproveHook(settings: any, hookScript: string): any {
  if (hasApproveHook(settings, hookScript)) return settings;
  const out = structuredClone(settings ?? {});
  out.hooks ??= {}; out.hooks.PreToolUse ??= [];
  const entry = { type: "command", command: `sh ${hookScript}`, timeout: 10 };
  const group = out.hooks.PreToolUse.find((g: any) => typeof g?.matcher === "string");
  if (group) (group.hooks ??= []).push(entry);
  else out.hooks.PreToolUse.push({ matcher: APPROVE_HOOK_MATCHER, hooks: [entry] });
  return out;
}

/** Remove the approve hook (idempotent); drops a matcher group left empty. */
export function withoutApproveHook(settings: any, hookScript: string): any {
  if (!hasApproveHook(settings, hookScript)) return settings;
  const out = structuredClone(settings);
  out.hooks.PreToolUse = out.hooks.PreToolUse
    .map((g: any) => ({ ...g, hooks: (g.hooks ?? []).filter((h: any) => !isApproveHookEntry(h, hookScript)) }))
    .filter((g: any) => g.hooks.length > 0);
  if (out.hooks.PreToolUse.length === 0) delete out.hooks.PreToolUse;
  return out;
}

/** ~/.openclaw-ccacp/openclaw.json: is this repo linked as a plugin? */
export function hasPluginLink(cfg: any, repoDir: string): boolean {
  return (cfg?.plugins?.load?.paths ?? []).includes(repoDir)
    && cfg?.plugins?.entries?.["cc-gateway"]?.enabled === true;
}

export function withPluginLink(cfg: any, repoDir: string): any {
  const out = structuredClone(cfg ?? {});
  out.plugins ??= {}; out.plugins.load ??= {}; out.plugins.load.paths ??= [];
  if (!out.plugins.load.paths.includes(repoDir)) out.plugins.load.paths.push(repoDir);
  out.plugins.entries ??= {};
  out.plugins.entries["cc-gateway"] = { ...(out.plugins.entries["cc-gateway"] ?? {}), enabled: true };
  return out;
}

export function withoutPluginLink(cfg: any, repoDir: string): any {
  if (!cfg?.plugins) return cfg;
  const out = structuredClone(cfg);
  if (out.plugins.load?.paths) {
    out.plugins.load.paths = out.plugins.load.paths.filter((p: string) => p !== repoDir);
    if (out.plugins.load.paths.length === 0) delete out.plugins.load.paths;
    if (Object.keys(out.plugins.load).length === 0) delete out.plugins.load;
  }
  if (out.plugins.entries?.["cc-gateway"]) delete out.plugins.entries["cc-gateway"];
  return out;
}

/** launchd plist for the gateway service, pointing at this repo's launch script. */
export function renderPlist(repoDir: string, home: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.squad.ccacp</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${repoDir}/scripts/ccacp-launchd.sh</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${home}/.openclaw-ccacp/gateway.log</string>
  <key>StandardErrorPath</key><string>${home}/.openclaw-ccacp/gateway.log</string>
</dict>
</plist>
`;
}
