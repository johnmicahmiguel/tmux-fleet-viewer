// Opt-in installer for the status hook. Not run by the viewer.
//
//   bun scripts/install-hook.ts --confirm            add the hook to ~/.claude/settings.json
//   bun scripts/install-hook.ts --confirm --remove   take it out again
//   SETTINGS_FILE=/path/settings.json ...  work on another file (used by the tests)
//
// It keeps every existing setting and hook. It only adds (or removes) entries
// whose command is this hook script, and it writes a backup first.

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Notification", "PermissionRequest", "Stop", "SessionEnd"] as const;

type HookCmd = { type: string; command: string; async?: boolean; timeout?: number };
type Matcher = { matcher?: string; hooks: HookCmd[] };
type Settings = { hooks?: Record<string, Matcher[]>; [k: string]: unknown };

export function addHook(settings: Settings, command: string): Settings {
  const out: Settings = structuredClone(settings);
  out.hooks = out.hooks ?? {};
  for (const ev of HOOK_EVENTS) {
    const list = (out.hooks[ev] = out.hooks[ev] ?? []);
    const present = list.some((m) => m.hooks?.some((h) => h.command === command));
    if (!present) list.push({ hooks: [{ type: "command", command, async: true, timeout: 5 }] });
  }
  return out;
}

export function removeHook(settings: Settings, command: string): Settings {
  const out: Settings = structuredClone(settings);
  if (!out.hooks) return out;
  for (const ev of Object.keys(out.hooks)) {
    out.hooks[ev] = out.hooks[ev]
      .map((m) => ({ ...m, hooks: (m.hooks ?? []).filter((h) => h.command !== command) }))
      .filter((m) => m.hooks.length > 0);
    if (out.hooks[ev].length === 0) delete out.hooks[ev];
  }
  return out;
}

if (import.meta.main) {
  // The real settings file needs an explicit --confirm, so a slip (or a test
  // that lost its SETTINGS_FILE) cannot change it.
  if (!process.env.SETTINGS_FILE && !process.argv.includes("--confirm")) {
    console.error("This changes ~/.claude/settings.json. Run again with --confirm to go ahead.");
    process.exit(2);
  }
  const file = process.env.SETTINGS_FILE || join(homedir(), ".claude", "settings.json");
  const command = resolve(process.env.FLEET_HOOK_PATH || join(import.meta.dir, "..", "hooks", "fleet-status-hook.sh"));
  const remove = process.argv.includes("--remove");
  const current: Settings = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const next = remove ? removeHook(current, command) : addHook(current, command);
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file)) copyFileSync(file, `${file}.fleet-viewer-backup-${Date.now()}`);
  const tmp = `${file}.fleet-viewer-tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(tmp, file);
  console.log(`${remove ? "Removed" : "Added"} ${command} ${remove ? "from" : "in"} ${file}`);
}
