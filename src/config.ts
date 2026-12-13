// Settings from the optional env file, and a summary of the active settings.
//
// The file is <config dir>/env, where the config dir is FLEET_CONFIG_DIR or
// ~/.config/tmux-fleet-viewer. It holds plain KEY=VALUE lines. Only PORT and
// FLEET_* keys count (FLEET_CONFIG_DIR itself does not, since it picks the
// file). Lines that start with # are comments. A value may be wrapped in
// single or double quotes. The process environment always wins, so a
// LaunchAgent or a shell can still override one setting.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function configDir(env: Record<string, string | undefined> = process.env): string {
  return env.FLEET_CONFIG_DIR || join(homedir(), ".config", "tmux-fleet-viewer");
}

export function envFilePath(env: Record<string, string | undefined> = process.env): string {
  return join(configDir(env), "env");
}

const KEY_RE = /^(PORT|FLEET_[A-Z0-9_]+)$/;

export interface ParsedEnv {
  values: Map<string, string>;
  /** Lines that were not comments or blank and were skipped, by line number. */
  skipped: { line: number; reason: string }[];
}

/** Parses env file text. Never throws. Later lines win. */
export function parseEnvFile(text: string): ParsedEnv {
  const values = new Map<string, string>();
  const skipped: ParsedEnv["skipped"] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const body = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = body.indexOf("=");
    if (eq <= 0) return void skipped.push({ line: i + 1, reason: "not KEY=VALUE" });
    const key = body.slice(0, eq).trim();
    let value = body.slice(eq + 1).trim();
    if (!KEY_RE.test(key)) return void skipped.push({ line: i + 1, reason: `${key} is not PORT or FLEET_*` });
    if (key === "FLEET_CONFIG_DIR") return void skipped.push({ line: i + 1, reason: "FLEET_CONFIG_DIR picks the file, so it cannot be set in it" });
    const q = value[0];
    if ((q === '"' || q === "'") && value.length >= 2 && value.endsWith(q)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, "");
    if (value.includes("\n") || value.includes("\0")) return void skipped.push({ line: i + 1, reason: "bad value" });
    // A leading ~/ means the home folder, as in a shell.
    if (value === "~" || value.startsWith("~/")) value = homedir() + value.slice(1);
    values.set(key, value);
  });
  return { values, skipped };
}

export interface AppliedEnv {
  file: string;
  found: boolean;
  /** Keys taken from the file. */
  applied: string[];
  /** Keys in the file that the process environment already set to another value. */
  overridden: string[];
  skipped: ParsedEnv["skipped"];
}

/** Reads the env file (if any) into env, for keys that env does not set yet. */
export function applyEnvFile(env: Record<string, string | undefined> = process.env): AppliedEnv {
  const file = envFilePath(env);
  const out: AppliedEnv = { file, found: false, applied: [], overridden: [], skipped: [] };
  if (!existsSync(file)) return out;
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    out.skipped.push({ line: 0, reason: "could not read the file" });
    return out;
  }
  out.found = true;
  const parsed = parseEnvFile(text);
  out.skipped = parsed.skipped;
  for (const [k, v] of parsed.values) {
    if (env[k] !== undefined && env[k] !== "") {
      if (env[k] !== v) out.overridden.push(k);
    } else {
      env[k] = v;
      out.applied.push(k);
    }
  }
  return out;
}

/** The settings that matter, with their defaults, for --print-config and the installer. */
export const SETTINGS: readonly { key: string; fallback: string }[] = [
  { key: "PORT", fallback: "4747" },
  { key: "FLEET_GROUPS_DIR", fallback: "<config>/groups (FLEET_CONDUCTOR_DIR also works)" },
  { key: "FLEET_REGISTRY", fallback: "<config>/projects.json" },
  { key: "FLEET_STATE_DIR", fallback: "~/.local/state/tmux-fleet-viewer" },
  { key: "FLEET_USAGE", fallback: "on" },
  { key: "FLEET_PORTS", fallback: "on" },
  { key: "FLEET_AGENTS", fallback: "on" },
  { key: "FLEET_REMOTE", fallback: "off" },
  { key: "FLEET_TMUX_BIN", fallback: "found on PATH" },
  { key: "FLEET_TMUX_SOCKET", fallback: "default tmux server" },
];

/** One line per setting: key, value and where it came from. Holds no secrets. */
export function describeSettings(env: Record<string, string | undefined>, applied: AppliedEnv): string[] {
  const fromFile = new Set(applied.applied);
  const lines = [`config dir: ${configDir(env)}`, `env file:   ${applied.file}${applied.found ? "" : " (none)"}`];
  for (const { key, fallback } of SETTINGS) {
    let v = env[key];
    if (key === "FLEET_GROUPS_DIR" && !v && env.FLEET_CONDUCTOR_DIR) v = env.FLEET_CONDUCTOR_DIR;
    const src = v === undefined || v === "" ? "default" : fromFile.has(key) ? "env file" : "environment";
    lines.push(`${key.padEnd(18)} ${v === undefined || v === "" ? fallback : v}  (${src})`);
  }
  for (const k of applied.overridden) lines.push(`note: ${k} in the env file is overridden by the environment`);
  for (const s of applied.skipped) lines.push(`note: env file line ${s.line} skipped: ${s.reason}`);
  return lines;
}
