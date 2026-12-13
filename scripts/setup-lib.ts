// The setup flow (bun run setup). Everything that touches the outside world
// goes through SetupDeps, so tests can run the whole flow with scripted
// answers in a temporary home folder.
//
// Rules: it never overwrites a file without a backup, it writes nothing until
// the user confirms the review screen, and a rerun with the same answers
// changes nothing.

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseEnvFile } from "../src/config.ts";
import { parseRegistry } from "../src/conductors.ts";

export const DEFAULT_PORT = 4747;
const LABEL = "com.tmux-fleet-viewer";

export interface SetupDeps {
  home: string;
  env: Record<string, string | undefined>;
  platform: string;
  bunVersion: string;
  interactive: boolean;
  color: boolean;
  /** Finds a command: PATH, then the usual install folders. */
  which: (cmd: string) => string | null;
  ask: (question: string) => Promise<string>;
  print: (line: string) => void;
  /** Runs scripts/install-launchagent.sh with this environment. Returns the exit code. */
  install: (env: Record<string, string>) => Promise<number>;
  waitForServer: (port: number) => Promise<boolean>;
  open: (url: string) => void;
  now: () => Date;
}

// ---------------------------------------------------------------------------
// Flags

export interface Flags {
  yes: boolean;
  help: boolean;
  configDir: string | null;
  groups: string | null | undefined; // undefined: not given; null: "none"
  importRegistry: string | null;
  port: number | undefined;
  install: boolean | undefined;
  open: boolean;
}

export class FlagError extends Error {}

export function parseFlags(argv: readonly string[]): Flags {
  const f: Flags = { yes: false, help: false, configDir: null, groups: undefined, importRegistry: null, port: undefined, install: undefined, open: true };
  const value = (i: number, name: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new FlagError(`${name} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--yes":
      case "-y":
        f.yes = true;
        break;
      case "--help":
      case "-h":
        f.help = true;
        break;
      case "--config-dir":
        f.configDir = value(i++, a);
        break;
      case "--groups": {
        const v = value(i++, a);
        f.groups = v === "none" ? null : v;
        break;
      }
      case "--import-registry":
        f.importRegistry = value(i++, a);
        break;
      case "--port": {
        const n = Number(value(i++, a));
        if (!Number.isInteger(n) || n < 1024 || n > 65535) throw new FlagError("--port takes a number from 1024 to 65535");
        f.port = n;
        break;
      }
      case "--install":
        f.install = true;
        break;
      case "--no-install":
        f.install = false;
        break;
      case "--no-open":
        f.open = false;
        break;
      default:
        throw new FlagError(`unknown option: ${a}`);
    }
  }
  return f;
}

export const USAGE = `Usage: bun run setup [options]

With no options, setup asks a few questions. Press Enter to take the
suggested answer. Nothing is written until you confirm the review screen.

Options for scripts (they skip the questions they answer):
  --yes, -y                 take the suggested answer for every other question
  --groups <folder|none>    the groups folder (subfolders, optional runs.md)
  --import-registry <file>  copy this project list into projects.json
  --port <number>           the port on 127.0.0.1 (default 4747)
  --install, --no-install   start at login with a LaunchAgent (macOS); with
                            --yes the default is --no-install
  --no-open                 do not open the page at the end
  --config-dir <folder>     settings folder (default ~/.config/tmux-fleet-viewer)
`;

// ---------------------------------------------------------------------------
// Checks

export interface Check {
  name: string;
  ok: boolean;
  required: boolean;
  detail: string;
  fix: string | null;
}

function versionAtLeast(v: string, min: [number, number]): boolean {
  const [a, b] = v.split(".").map((x) => Number.parseInt(x, 10) || 0);
  return a > min[0] || (a === min[0] && b >= min[1]);
}

export function runChecks(d: SetupDeps): Check[] {
  const tmux = d.env.FLEET_TMUX_BIN || d.which("tmux");
  const claude = d.env.FLEET_CLAUDE_BIN || d.which("claude");
  const mac = d.platform === "darwin";
  return [
    { name: "macOS", ok: mac, required: false, detail: mac ? "found" : `this is ${d.platform}: the Live grid works, the Ports tab and start at login are macOS only`, fix: null },
    { name: "tmux", ok: !!tmux, required: true, detail: tmux ?? "not found", fix: tmux ? null : mac ? "brew install tmux" : "install tmux with your package manager" },
    {
      name: "Bun",
      ok: versionAtLeast(d.bunVersion, [1, 3]),
      required: true,
      detail: `version ${d.bunVersion}`,
      fix: versionAtLeast(d.bunVersion, [1, 3]) ? null : "bun upgrade",
    },
    {
      name: "Claude Code",
      ok: !!claude,
      required: false,
      detail: claude ? claude : "not found (optional: the grid works for any tmux session, the Claude status and Usage tab need it)",
      fix: claude ? null : "npm install -g @anthropic-ai/claude-code",
    },
  ];
}

// ---------------------------------------------------------------------------
// Current state

export interface Current {
  configDir: string;
  envFile: string;
  envText: string | null;
  env: Map<string, string>;
  projectsFile: string;
  projectsCount: number | null; // null: no file
  groupsDir: string | null;
  port: number;
  agentInstalled: boolean;
  plist: string;
}

export function readCurrent(d: SetupDeps, flags: Flags): Current {
  const configDir = resolve(expandHome(flags.configDir ?? d.env.FLEET_CONFIG_DIR ?? join(d.home, ".config", "tmux-fleet-viewer"), d.home));
  const envFile = join(configDir, "env");
  const envText = existsSync(envFile) ? readFileSync(envFile, "utf8") : null;
  const env = envText === null ? new Map<string, string>() : parseEnvFile(envText).values;
  const projectsFile = env.get("FLEET_REGISTRY") ?? join(configDir, "projects.json");
  let projectsCount: number | null = null;
  if (existsSync(projectsFile)) projectsCount = parseRegistry(readFileSync(projectsFile, "utf8")).size;
  const plist = join(d.home, "Library", "LaunchAgents", `${LABEL}.plist`);
  return {
    configDir,
    envFile,
    envText,
    env,
    projectsFile,
    projectsCount,
    groupsDir: env.get("FLEET_GROUPS_DIR") ?? env.get("FLEET_CONDUCTOR_DIR") ?? null,
    port: Number(env.get("PORT")) || DEFAULT_PORT,
    agentInstalled: existsSync(plist),
    plist,
  };
}

function expandHome(p: string, home: string): string {
  return p === "~" || p.startsWith("~/") ? home + p.slice(1) : p;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** A folder looks like a groups folder when one of its subfolders holds a runs.md. */
export function looksLikeGroups(dir: string): number {
  if (!isDir(dir)) return 0;
  let n = 0;
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".")) continue;
    if (existsSync(join(dir, name, "runs.md"))) n++;
  }
  return n;
}

/** Folders that may already be groups folders, best first. */
export function detectGroups(d: SetupDeps, cur: Current): { dir: string; groups: number }[] {
  const out: { dir: string; groups: number }[] = [];
  const seen = new Set<string>();
  for (const dir of [cur.groupsDir, join(cur.configDir, "groups"), join(d.home, ".claude-conductor")]) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    const n = looksLikeGroups(dir);
    if (n > 0) out.push({ dir, groups: n });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Plan

export interface Choices {
  groupsDir: string | null;
  importRegistry: string | null;
  port: number;
  install: boolean;
}

export interface FileStep {
  path: string;
  content: string;
  mode: number;
  action: "create" | "update" | "unchanged";
  backup: string | null;
}

export interface Plan {
  choices: Choices;
  files: FileStep[];
  mkdirs: string[];
  install: boolean;
}

export function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

const ENV_HEADER = `# tmux fleet viewer settings. Written by bun run setup; safe to edit.
# One KEY=VALUE per line. Only PORT and FLEET_* keys count.
# The environment wins over this file. See the README for every setting.
`;

/** Sets or removes keys in env file text, and keeps every other line as it was. */
export function mergeEnv(text: string | null, updates: Record<string, string | null>): string {
  const lines = text === null ? ENV_HEADER.trimEnd().split("\n") : text.replace(/\n$/, "").split("\n");
  const done = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=/.exec(line);
    if (m && m[1] in updates) {
      const v = updates[m[1]];
      if (v !== null && !done.has(m[1])) out.push(`${m[1]}=${v}`);
      done.add(m[1]);
      continue;
    }
    out.push(line);
  }
  for (const [k, v] of Object.entries(updates)) if (!done.has(k) && v !== null) out.push(`${k}=${v}`);
  return `${out.join("\n")}\n`;
}

export class PlanError extends Error {}

export function buildPlan(d: SetupDeps, cur: Current, c: Choices): Plan {
  const now = stamp(d.now());
  const files: FileStep[] = [];
  const step = (path: string, content: string, mode: number): FileStep => {
    const old = existsSync(path) ? readFileSync(path, "utf8") : null;
    const action = old === null ? "create" : old === content ? "unchanged" : "update";
    return { path, content, mode, action, backup: action === "update" ? `${path}.backup-${now}` : null };
  };

  // Projects list: imported, kept, or an empty list.
  if (c.importRegistry) {
    const src = resolve(expandHome(c.importRegistry, d.home));
    if (!existsSync(src)) throw new PlanError(`project list not found: ${src}`);
    const text = readFileSync(src, "utf8");
    const n = parseRegistry(text).size;
    if (n === 0) throw new PlanError(`no projects in ${src}: it must be a JSON list of {"slug", "name", "path"}`);
    files.push(step(cur.projectsFile, text.endsWith("\n") ? text : `${text}\n`, 0o600));
  } else if (cur.projectsCount === null) {
    files.push(step(cur.projectsFile, "[]\n", 0o600));
  }

  const defaultGroups = join(cur.configDir, "groups");
  const env = mergeEnv(cur.envText, {
    FLEET_GROUPS_DIR: c.groupsDir && c.groupsDir !== defaultGroups ? c.groupsDir : null,
    FLEET_CONDUCTOR_DIR: null,
    PORT: String(c.port),
  });
  files.push(step(cur.envFile, env, 0o600));

  const mkdirs = [cur.configDir];
  if (c.groupsDir === defaultGroups) mkdirs.push(defaultGroups);
  return { choices: c, files, mkdirs, install: c.install };
}

export function applyPlan(plan: Plan): string[] {
  const done: string[] = [];
  for (const dir of plan.mkdirs) mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const f of plan.files) {
    if (f.action === "unchanged") continue;
    mkdirSync(dirname(f.path), { recursive: true, mode: 0o700 });
    if (f.backup) {
      copyFileSync(f.path, f.backup);
      done.push(`backed up ${f.path} to ${f.backup}`);
    }
    writeFileSync(f.path, f.content, { mode: f.mode });
    done.push(`${f.action === "create" ? "created" : "updated"} ${f.path}`);
  }
  return done;
}

// ---------------------------------------------------------------------------
// The flow

const MENU = ["Groups folder", "Projects list", "Start at login", "Port"] as const;

export async function runSetup(argv: readonly string[], d: SetupDeps): Promise<number> {
  const c = d.color;
  const bold = (s: string) => (c ? `\x1b[1m${s}\x1b[0m` : s);
  const dim = (s: string) => (c ? `\x1b[2m${s}\x1b[0m` : s);
  const green = (s: string) => (c ? `\x1b[32m${s}\x1b[0m` : s);
  const red = (s: string) => (c ? `\x1b[31m${s}\x1b[0m` : s);
  const yellow = (s: string) => (c ? `\x1b[33m${s}\x1b[0m` : s);
  const p = d.print;

  let flags: Flags;
  try {
    flags = parseFlags(argv);
  } catch (e) {
    p(red(String((e as Error).message)));
    p(USAGE);
    return 2;
  }
  if (flags.help) {
    p(USAGE);
    return 0;
  }
  const asking = d.interactive && !flags.yes;
  if (!d.interactive && !flags.yes) {
    p(red("No terminal to ask questions in. Run with --yes and the options you need (see --help)."));
    return 2;
  }

  // Welcome
  p("");
  p(bold("tmux fleet viewer setup"));
  p("Watch every tmux session (and every Claude Code session in it) on one local page,");
  p("with a live screen and a needs-you, working or idle status for each.");
  p(dim("The viewer is read-only: it never types into a pane, closes a session or changes tmux."));
  p("");

  // Checks
  p(bold("Checking your Mac"));
  const checks = runChecks(d);
  for (const k of checks) {
    const mark = k.ok ? green("  ✓") : k.required ? red("  ✗") : yellow("  !");
    p(`${mark} ${k.name.padEnd(12)} ${k.detail}`);
    if (k.fix) p(`      fix: ${bold(k.fix)}`);
  }
  const blocking = checks.filter((k) => k.required && !k.ok);
  if (blocking.length > 0) p(yellow(`  Setup goes on, but the viewer needs ${blocking.map((k) => k.name).join(" and ")} to run.`));
  p("");

  const cur = readCurrent(d, flags);
  const mac = d.platform === "darwin";
  const detected = detectGroups(d, cur);

  // Suggested answers: the current setting, else what we detected, else the default.
  const choices: Choices = {
    groupsDir: flags.groups !== undefined ? (flags.groups === null ? null : resolve(expandHome(flags.groups, d.home))) : (cur.groupsDir ?? detected[0]?.dir ?? null),
    importRegistry: flags.importRegistry,
    port: flags.port ?? cur.port,
    // First run: suggest start at login. Rerun: keep what is there now, and
    // reinstall only when the agent is installed (to restart it on the new settings).
    install: mac && (flags.install ?? (asking ? (cur.envText === null ? true : cur.agentInstalled) : false)),
  };
  if (flags.install && !mac) {
    p(red("--install needs macOS (it makes a LaunchAgent)."));
    return 2;
  }

  const askYesNo = async (q: string, def: boolean): Promise<boolean> => {
    for (let i = 0; i < 3; i++) {
      const a = (await d.ask(`${q} ${dim(def ? "[Y/n]" : "[y/N]")} `)).trim().toLowerCase();
      if (a === "") return def;
      if (a === "y" || a === "yes") return true;
      if (a === "n" || a === "no") return false;
      p("  Please answer y or n.");
    }
    return def;
  };

  const askGroups = async () => {
    p(bold("Groups"));
    p("Group sessions by project. A groups folder has one subfolder per group; a session");
    p("joins a group when its name starts with the folder name (acme-api-fix joins acme-api).");
    p("A runs.md table in a subfolder can also name sessions and mark them done.");
    for (const g of detected) p(`  found ${g.dir} ${dim(`(${g.groups} folder${g.groups === 1 ? "" : "s"} with runs.md)`)}`);
    const def = choices.groupsDir;
    const shown = def ?? "none";
    for (let i = 0; i < 3; i++) {
      const a = (await d.ask(`Groups folder ${dim(`(Enter for ${shown}, "none" for one grid, or a path)`)} `)).trim();
      if (a === "") return;
      if (a === "none") {
        choices.groupsDir = null;
        return;
      }
      const dir = resolve(expandHome(a, d.home));
      if (isDir(dir) || dir === join(cur.configDir, "groups")) {
        choices.groupsDir = dir;
        return;
      }
      p(`  ${dir} is not a folder. Make it first, or press Enter.`);
    }
  };

  const askProjects = async () => {
    p(bold("Projects list"));
    p("An optional list of projects (slug, name, repo path). It gives groups a readable name,");
    p("lets the Finished tab check merged branches, and maps ports and usage to projects.");
    if (cur.projectsCount !== null) p(`  ${cur.projectsFile} has ${cur.projectsCount} project${cur.projectsCount === 1 ? "" : "s"}.`);
    const def = cur.projectsCount !== null ? "keep it" : "start empty";
    for (let i = 0; i < 3; i++) {
      const a = (await d.ask(`Import a project list from a file? ${dim(`(Enter to ${def}, or a path to a JSON file)`)} `)).trim();
      if (a === "") return;
      const src = resolve(expandHome(a, d.home));
      if (existsSync(src) && parseRegistry(readFileSync(src, "utf8")).size > 0) {
        choices.importRegistry = src;
        return;
      }
      p(`  ${src} is not a JSON list of projects. Try again, or press Enter.`);
    }
  };

  const askLogin = async () => {
    if (!mac) return;
    p(bold("Start at login"));
    p("Keep the viewer running in the background and start it when you log in (a LaunchAgent).");
    choices.install = await askYesNo(cur.agentInstalled ? "Reinstall the LaunchAgent with these settings?" : "Start the viewer at login?", choices.install);
  };

  const askPort = async () => {
    p(bold("Port"));
    for (let i = 0; i < 3; i++) {
      const a = (await d.ask(`Port on 127.0.0.1 ${dim(`(Enter for ${choices.port})`)} `)).trim();
      if (a === "") return;
      const n = Number(a);
      if (Number.isInteger(n) && n >= 1024 && n <= 65535) {
        choices.port = n;
        return;
      }
      p("  Use a number from 1024 to 65535.");
    }
  };

  const askers = [askGroups, askProjects, askLogin, askPort];

  if (asking && cur.envText !== null) {
    // Rerun: show the settings and let the user change one.
    p(bold("Current settings") + dim(`  (${cur.envFile})`));
    const summary = [
      cur.groupsDir ?? "none (one grid)",
      cur.projectsCount === null ? "none" : `${cur.projectsCount} in ${cur.projectsFile}`,
      !mac ? "not available" : cur.agentInstalled ? "on (LaunchAgent installed)" : "off",
      String(cur.port),
    ];
    MENU.forEach((m, i) => p(`  ${i + 1}. ${m.padEnd(17)} ${summary[i]}`));
    const a = (await d.ask(`Change one? ${dim("(a number, \"all\" to go through every question, or Enter to keep everything)")} `)).trim().toLowerCase();
    if (a === "all") {
      for (const f of askers) await f();
    } else if (/^[1-4]$/.test(a)) {
      p("");
      await askers[Number(a) - 1]();
    } else if (a === "") {
      p(green("Nothing changed."));
      if (cur.agentInstalled) p(`The viewer runs at http://127.0.0.1:${cur.port}/`);
      return 0;
    }
  } else if (asking) {
    p(dim("A few questions. Press Enter to take the suggested answer."));
    p("");
    for (const f of askers) {
      await f();
      p("");
    }
  }

  // Review
  let plan: Plan;
  try {
    plan = buildPlan(d, cur, choices);
  } catch (e) {
    p(red(String((e as Error).message)));
    return 1;
  }
  p("");
  p(bold("Review"));
  p(`  Groups folder     ${choices.groupsDir ?? "none (one grid of all sessions)"}`);
  p(`  Projects list     ${choices.importRegistry ? `import ${choices.importRegistry}` : cur.projectsCount !== null ? `keep (${cur.projectsCount})` : "empty list"}`);
  p(`  Start at login    ${!mac ? "not available" : choices.install ? (cur.agentInstalled ? "yes (reinstall and restart the LaunchAgent)" : "yes (install the LaunchAgent)") : cur.agentInstalled ? "no change (the LaunchAgent stays as it is)" : "no"}`);
  p(`  Address           http://127.0.0.1:${choices.port}/ (this Mac only)`);
  p("  Files:");
  for (const f of plan.files) {
    const what = f.action === "unchanged" ? dim("unchanged") : f.action === "create" ? "create" : `update, old copy saved as ${f.backup}`;
    p(`    ${f.path}  ${what}`);
  }
  if (asking && !(await askYesNo("Write these settings?", true))) {
    p("Nothing written.");
    return 1;
  }

  for (const line of applyPlan(plan)) p(green(`  ${line}`));
  if (plan.files.every((f) => f.action === "unchanged")) p(green("  settings already up to date"));

  const url = `http://127.0.0.1:${choices.port}/`;
  if (plan.install) {
    p("");
    p(bold("Installing the LaunchAgent"));
    const env: Record<string, string> = {};
    // The settings live in the env file. Do not copy shell FLEET_* values into
    // the LaunchAgent, where they would override the file.
    for (const [k, v] of Object.entries(d.env)) if (v !== undefined && !k.startsWith("FLEET_")) env[k] = v;
    for (const k of ["FLEET_STATE_DIR", "FLEET_LABEL", "FLEET_APP_DIR", "FLEET_BUN"]) if (d.env[k]) env[k] = d.env[k]!;
    if (flags.configDir) env.FLEET_CONFIG_DIR = cur.configDir;
    const code = await d.install(env);
    if (code !== 0) {
      p(red(`The installer failed (exit ${code}). Your settings are saved; run bun run setup again to retry.`));
      return 1;
    }
    if (await d.waitForServer(choices.port)) {
      p(green(`  The viewer runs at ${url}`));
      if (flags.open) d.open(url);
    } else {
      p(yellow(`  The viewer did not answer yet. Check ~/.local/state/tmux-fleet-viewer/server.log`));
    }
  }

  p("");
  p(bold("What next"));
  if (!plan.install) p(`  Start the viewer:      bun start   ${dim(`then open ${url}`)}`);
  p("  Start a session:       tmux new -s myproject-task   (it shows up on the page in 2 s)");
  p(`  Group sessions:        add a folder per project in ${choices.groupsDir ?? join(cur.configDir, "groups")}`);
  p("  Menu bar app (macOS):  scripts/build-menubar.sh");
  p(`  Change settings:       bun run setup   ${dim(`(or edit ${cur.envFile})`)}`);
  return 0;
}
