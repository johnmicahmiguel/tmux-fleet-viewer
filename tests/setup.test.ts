// The setup flow, run end to end in a temporary home folder with scripted
// answers and a fake installer. Nothing here touches the real home folder.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeEnv, parseFlags, runSetup, type SetupDeps } from "../scripts/setup-lib.ts";

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

interface Fake {
  deps: SetupDeps;
  out: string[];
  installs: Record<string, string>[];
  opened: string[];
  asked: string[];
  home: string;
  cfg: string;
}

function fake(o: { answers?: string[]; interactive?: boolean; platform?: string; which?: Record<string, string | null>; env?: Record<string, string>; home?: string; installCode?: number } = {}): Fake {
  const home = o.home ?? mkdtempSync(join(tmpdir(), "fv-setup-"));
  if (!o.home) homes.push(home);
  const answers = [...(o.answers ?? [])];
  const f: Fake = { out: [], installs: [], opened: [], asked: [], home, cfg: join(home, ".config", "tmux-fleet-viewer"), deps: null as unknown as SetupDeps };
  const which = { tmux: "/opt/homebrew/bin/tmux", claude: "/Users/alex/.local/bin/claude", ...(o.which ?? {}) };
  f.deps = {
    home,
    env: { HOME: home, PATH: "/usr/bin:/bin", ...(o.env ?? {}) },
    platform: o.platform ?? "darwin",
    bunVersion: "1.3.14",
    interactive: o.interactive ?? true,
    color: false,
    which: (cmd) => (which as Record<string, string | null>)[cmd] ?? null,
    ask: async (q) => {
      f.asked.push(q);
      if (answers.length === 0) throw new Error(`no scripted answer for: ${q}`);
      return answers.shift()!;
    },
    print: (line) => f.out.push(line),
    install: async (env) => {
      f.installs.push(env);
      return o.installCode ?? 0;
    },
    waitForServer: async () => true,
    open: (url) => f.opened.push(url),
    now: () => new Date(2026, 0, 2, 3, 4, 5),
  };
  return f;
}

const text = (f: Fake) => f.out.join("\n");
const envOf = (f: Fake) => readFileSync(join(f.cfg, "env"), "utf8");
const backups = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((n) => n.includes(".backup-")) : []);

function groupsFolder(home: string, name = "work"): string {
  const dir = join(home, name);
  for (const g of ["acme-api", "demo-web"]) {
    mkdirSync(join(dir, g), { recursive: true });
    writeFileSync(join(dir, g, "runs.md"), "| slug | tmux | status |\n|---|---|---|\n");
  }
  return dir;
}

function projectList(home: string): string {
  const p = join(home, "list.json");
  writeFileSync(p, JSON.stringify([{ slug: "acme-api", name: "Acme API", path: "/Users/alex/code/acme-api" }]));
  return p;
}

describe("first run, interactive", () => {
  test("a plain user presses Enter everywhere and gets a working setup", async () => {
    const f = fake({ answers: ["", "", "", "", ""], env: { FLEET_PORTS: "0", FLEET_REGISTRY: "/elsewhere.json" } });
    expect(await runSetup([], f.deps)).toBe(0);
    const t = text(f);
    // Welcome, read-only promise, checks
    expect(t).toContain("tmux fleet viewer setup");
    expect(t).toContain("read-only");
    expect(t).toMatch(/✓ tmux\s+\/opt\/homebrew\/bin\/tmux/);
    expect(t).toMatch(/✓ Bun\s+version 1\.3\.14/);
    // Questions in order, then the review before anything is written
    expect(f.asked.map((q) => q.split(" ")[0])).toEqual(["Groups", "Import", "Start", "Port", "Write"]);
    expect(t.indexOf("Review")).toBeLessThan(t.indexOf("created"));
    // Files
    expect(envOf(f)).toContain("PORT=4747\n");
    expect(envOf(f)).not.toContain("FLEET_GROUPS_DIR");
    expect(readFileSync(join(f.cfg, "projects.json"), "utf8")).toBe("[]\n");
    // Installed at login and opened, with settings kept out of the LaunchAgent
    expect(f.installs.length).toBe(1);
    expect(Object.keys(f.installs[0]).filter((k) => k.startsWith("FLEET_"))).toEqual([]);
    expect(f.opened).toEqual(["http://127.0.0.1:4747/"]);
    expect(t).toContain("What next");
  });

  test("a found groups folder is the suggested answer", async () => {
    const f = fake({ answers: ["", "", "n", "", ""] });
    const dir = groupsFolder(f.home, ".claude-conductor");
    expect(await runSetup([], f.deps)).toBe(0);
    expect(text(f)).toContain(`found ${dir} (2 folders with runs.md)`);
    expect(envOf(f)).toContain(`FLEET_GROUPS_DIR=${dir}\n`);
    expect(envOf(f)).not.toContain("FLEET_LIMITS");
    expect(f.installs).toEqual([]);
    expect(text(f)).toContain("Start the viewer:      bun start");
  });

  test("bad answers are asked again; a project list can be imported by path", async () => {
    const home = mkdtempSync(join(tmpdir(), "fv-setup-"));
    homes.push(home);
    const list = projectList(home);
    const f = fake({ home, answers: ["/no/such/folder", "none", "/no/list.json", list, "maybe", "n", "80", "4800", "y"] });
    expect(await runSetup([], f.deps)).toBe(0);
    const t = text(f);
    expect(t).toContain("is not a folder");
    expect(t).toContain("is not a JSON list of projects");
    expect(t).toContain("Please answer y or n.");
    expect(t).toContain("Use a number from 1024 to 65535.");
    expect(envOf(f)).toContain("PORT=4800\n");
    expect(readFileSync(join(f.cfg, "projects.json"), "utf8")).toContain('"Acme API"');
  });

  test("saying no at the review writes nothing", async () => {
    const f = fake({ answers: ["", "", "", "", "n"] });
    expect(await runSetup([], f.deps)).toBe(1);
    expect(text(f)).toContain("Nothing written.");
    expect(existsSync(f.cfg)).toBe(false);
    expect(f.installs).toEqual([]);
  });
});

describe("checks", () => {
  test("missing tools fail clearly with the fix command, and setup goes on", async () => {
    const f = fake({ answers: ["", "", "n", "", ""], which: { tmux: null, claude: null } });
    f.deps.bunVersion = "1.1.0";
    expect(await runSetup([], f.deps)).toBe(0);
    const t = text(f);
    expect(t).toMatch(/✗ tmux\s+not found/);
    expect(t).toContain("fix: brew install tmux");
    expect(t).toMatch(/✗ Bun\s+version 1\.1\.0/);
    expect(t).toContain("fix: bun upgrade");
    expect(t).toMatch(/! Claude Code\s+not found \(optional/);
    expect(t).toContain("fix: npm install -g @anthropic-ai/claude-code");
    expect(t).toContain("the viewer needs tmux and Bun to run");
  });
  test("on Linux start at login is not offered", async () => {
    const f = fake({ answers: ["", "", "", ""], platform: "linux" });
    expect(await runSetup([], f.deps)).toBe(0);
    expect(f.asked.some((q) => q.startsWith("Start"))).toBe(false);
    expect(text(f)).toContain("Start at login    not available");
  });
});

describe("rerun", () => {
  test("shows the current settings, changes one, and backs up the old file", async () => {
    const f = fake({ answers: ["", "", "n", "", ""] });
    await runSetup([], f.deps);
    const before = envOf(f);
    const g = fake({ home: f.home, answers: ["4", "4800", ""] });
    expect(await runSetup([], g.deps)).toBe(0);
    const t = text(g);
    expect(t).toContain("Current settings");
    expect(t).toMatch(/4\. Port\s+4747/);
    expect(g.asked.length).toBe(3);
    expect(envOf(g)).toContain("PORT=4800\n");
    const b = backups(f.cfg);
    expect(b).toEqual(["env.backup-20260102-030405"]);
    expect(readFileSync(join(f.cfg, b[0]), "utf8")).toBe(before);
  });
  test("changing one setting does not install a LaunchAgent that was off", async () => {
    const f = fake({ answers: ["", "", "n", "", ""] });
    await runSetup([], f.deps);
    const g = fake({ home: f.home, answers: ["4", "4800", ""] });
    await runSetup([], g.deps);
    expect(text(g)).toContain("Start at login    no");
    expect(g.installs).toEqual([]);
  });
  test("with a LaunchAgent installed, a change reinstalls it so it restarts on the new settings", async () => {
    const f = fake({ answers: ["", "", "n", "", ""] });
    await runSetup([], f.deps);
    mkdirSync(join(f.home, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(join(f.home, "Library", "LaunchAgents", "com.tmux-fleet-viewer.plist"), "<plist/>");
    const g = fake({ home: f.home, answers: ["4", "4800", ""] });
    await runSetup([], g.deps);
    expect(text(g)).toContain("yes (reinstall and restart the LaunchAgent)");
    expect(g.installs.length).toBe(1);
  });
  test("shell FLEET_* values do not reach the LaunchAgent, so the env file decides", async () => {
    const f = fake({ interactive: false, env: { FLEET_PORTS: "0", FLEET_STATE_DIR: "/s", FLEET_LABEL: "x.y" } });
    await runSetup(["--yes", "--install", "--no-open"], f.deps);
    expect(f.installs[0].FLEET_PORTS).toBeUndefined();
    expect(f.installs[0].FLEET_STATE_DIR).toBe("/s");
    expect(f.installs[0].FLEET_LABEL).toBe("x.y");
  });
  test("Enter keeps everything and writes nothing", async () => {
    const f = fake({ answers: ["", "", "n", "", ""] });
    await runSetup([], f.deps);
    const g = fake({ home: f.home, answers: [""] });
    expect(await runSetup([], g.deps)).toBe(0);
    expect(text(g)).toContain("Nothing changed.");
    expect(backups(f.cfg)).toEqual([]);
  });
  test("a hand edit in the env file survives a change", async () => {
    const f = fake({ answers: ["", "", "n", "", ""] });
    await runSetup([], f.deps);
    writeFileSync(join(f.cfg, "env"), `${envOf(f)}# mine\nFLEET_PORTS=0\n`);
    const g = fake({ home: f.home, answers: ["4", "4801", ""] });
    await runSetup([], g.deps);
    expect(envOf(g)).toContain("# mine\nFLEET_PORTS=0\n");
    expect(envOf(g)).toContain("PORT=4801\n");
  });
});

describe("non-interactive", () => {
  test("--yes gives a working setup with every default and no install", async () => {
    const f = fake({ interactive: false });
    expect(await runSetup(["--yes"], f.deps)).toBe(0);
    expect(f.asked).toEqual([]);
    expect(envOf(f)).toContain("PORT=4747\n");
    expect(existsSync(join(f.cfg, "projects.json"))).toBe(true);
    expect(f.installs).toEqual([]);
  });
  test("flags set everything; a rerun with the same flags changes nothing", async () => {
    const f = fake({ interactive: false });
    const dir = groupsFolder(f.home);
    const list = projectList(f.home);
    const argv = ["--yes", "--groups", dir, "--import-registry", list, "--port", "4747", "--install", "--no-open"];
    expect(await runSetup(argv, f.deps)).toBe(0);
    expect(envOf(f)).toContain(`FLEET_GROUPS_DIR=${dir}\nPORT=4747\n`);
    expect(readFileSync(join(f.cfg, "projects.json"), "utf8")).toBe(`${readFileSync(list, "utf8")}\n`);
    expect(f.installs.length).toBe(1);
    expect(f.opened).toEqual([]);
    const g = fake({ interactive: false, home: f.home });
    expect(await runSetup(argv, g.deps)).toBe(0);
    expect(text(g)).toContain("settings already up to date");
    expect(backups(f.cfg)).toEqual([]);
  });
  test("importing over an existing list keeps a backup", async () => {
    const f = fake({ interactive: false });
    await runSetup(["--yes"], f.deps);
    const g = fake({ interactive: false, home: f.home });
    expect(await runSetup(["--yes", "--import-registry", projectList(f.home)], g.deps)).toBe(0);
    expect(backups(f.cfg)).toEqual(["projects.json.backup-20260102-030405"]);
  });
  test("a bad project list stops before anything is written", async () => {
    const f = fake({ interactive: false });
    writeFileSync(join(f.home, "bad.json"), '{"not": "a list"}');
    expect(await runSetup(["--yes", "--import-registry", join(f.home, "bad.json")], f.deps)).toBe(1);
    expect(text(f)).toContain("no projects in");
    expect(existsSync(f.cfg)).toBe(false);
  });
  test("--config-dir picks another folder and reaches the installer", async () => {
    const f = fake({ interactive: false });
    const other = join(f.home, "cfg");
    expect(await runSetup(["--yes", "--config-dir", other, "--install"], f.deps)).toBe(0);
    expect(existsSync(join(other, "env"))).toBe(true);
    expect(f.installs[0].FLEET_CONFIG_DIR).toBe(other);
  });
  test("no terminal and no --yes, bad flags, and --install off macOS are refused", async () => {
    expect(await runSetup([], fake({ interactive: false }).deps)).toBe(2);
    expect(await runSetup(["--limits", "on"], fake().deps)).toBe(2);
    expect(await runSetup(["--yes", "--install"], fake({ platform: "linux", interactive: false }).deps)).toBe(2);
  });
  test("a failed install keeps the settings and says how to retry", async () => {
    const f = fake({ interactive: false, installCode: 5 });
    expect(await runSetup(["--yes", "--install"], f.deps)).toBe(1);
    expect(text(f)).toContain("The installer failed (exit 5)");
    expect(existsSync(join(f.cfg, "env"))).toBe(true);
  });
});

describe("helpers", () => {
  test("mergeEnv sets, replaces and removes keys and keeps the rest", () => {
    expect(mergeEnv("# c\nA_KEEP=1\nPORT=1\nFLEET_X=1\n", { PORT: "2", FLEET_X: null, FLEET_NEW: "y" })).toBe("# c\nA_KEEP=1\nPORT=2\nFLEET_NEW=y\n");
    expect(mergeEnv(null, { PORT: "4747" })).toMatch(/^# tmux fleet viewer settings[\s\S]*\nPORT=4747\n$/);
  });
  test("parseFlags", () => {
    expect(parseFlags(["--groups", "none", "-y"])).toMatchObject({ groups: null, yes: true });
    expect(() => parseFlags(["--port", "80"])).toThrow();
    expect(() => parseFlags(["--groups"])).toThrow();
    expect(() => parseFlags(["--what"])).toThrow();
  });
});
