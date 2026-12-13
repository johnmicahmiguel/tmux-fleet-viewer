import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseRegistry } from "../src/conductors.ts";
import { parsePs } from "../src/layers.ts";
import {
  PortsService,
  buildGroups,
  cleanCommand,
  findGitRoot,
  isLoopback,
  nameFromCommand,
  paneAncestor,
  parseEtime,
  parseLsofCwd,
  parseLsofListen,
  parseLsofNames,
  parseNetstatListen,
  parsePsInfo,
  projectName,
  splitHostPort,
  type PortsDeps,
  type SessionMap,
} from "../src/ports.ts";
import type { ExecResult } from "../src/exec.ts";

const FIX = join(import.meta.dir, "..", "fixtures", "ports");
const fixture = (name: string) => readFileSync(join(FIX, name), "utf8");
const ok = (stdout: string, code = 0): ExecResult => ({ ok: code === 0, code, stdout, stderr: "", timedOut: false });

const GIT_ROOTS = new Set(["/Users/dev/code/shop", "/Users/dev/code/shop-wt/feat-cart", "/Users/dev/code/lab"]);
const hasGit = (dir: string) => GIT_ROOTS.has(dir);
const PANES = [
  { panePid: 180, sessionName: "shop-feat-cart" },
  { panePid: 720, sessionName: "lab-1" },
];
const registry = parseRegistry(
  JSON.stringify([
    { slug: "shop", name: "Shop", path: "/Users/dev/code/shop" },
    { slug: "blog", name: "Blog", path: "/Users/dev/code/blog" },
  ]),
);
const sessions: SessionMap = { rows: new Map(), slugs: ["shop", "blog"], registry };

describe("lsof parsing", () => {
  test("splits host and port for every lsof name form", () => {
    expect(splitHostPort("127.0.0.1:3000", "IPv4")).toEqual({ address: "127.0.0.1", port: 3000 });
    expect(splitHostPort("[::1]:3000", "IPv6")).toEqual({ address: "::1", port: 3000 });
    expect(splitHostPort("*:3000", "IPv4")).toEqual({ address: "0.0.0.0", port: 3000 });
    expect(splitHostPort("*:3000", "IPv6")).toEqual({ address: "::", port: 3000 });
    expect(splitHostPort("[fe80::1%lo0]:631", "IPv6")).toEqual({ address: "fe80::1%lo0", port: 631 });
    expect(splitHostPort("not-a-port", "IPv4")).toBeNull();
    expect(splitHostPort("*:0", "IPv4")).toBeNull();
    expect(splitHostPort("*:70000", "IPv4")).toBeNull();
  });

  test("parses listeners, drops duplicates, unix sockets and bad names", () => {
    const l = parseLsofListen(fixture("lsof-listen.txt"));
    expect(l.map((x) => `${x.pid} ${x.process} ${x.family} ${x.address} ${x.port}`)).toEqual([
      "100 rapportd IPv4 0.0.0.0 58386",
      "100 rapportd IPv6 :: 58386",
      "200 node IPv4 127.0.0.1 3000",
      "200 node IPv6 ::1 3000",
      "200 node IPv4 127.0.0.1 9229",
      "300 next-server IPv6 :: 3007",
      "400 Python IPv4 127.0.0.1 8000",
      "500 postgres IPv4 127.0.0.1 5432",
      "600 gone IPv4 127.0.0.1 4321",
      "700 devserver IPv4 192.168.1.20 9000",
    ]);
  });

  test("accepts the older form with the state after the name", () => {
    expect(parseLsofListen("p9\ncx\nf1\ntIPv4\nn127.0.0.1:80 (LISTEN)\n")).toEqual([{ pid: 9, process: "x", family: "IPv4", address: "127.0.0.1", port: 80 }]);
  });

  test("empty or junk output gives no listeners", () => {
    expect(parseLsofListen("")).toEqual([]);
    expect(parseLsofListen("lsof: WARNING: something\n")).toEqual([]);
  });

  test("parses working folders; a pid that exited is just missing", () => {
    const m = parseLsofCwd(fixture("lsof-cwd.txt"));
    expect(m.get(200)).toBe("/Users/dev/code/shop-wt/feat-cart/apps/api");
    expect(m.get(100)).toBe("/");
    expect(m.has(600)).toBe(false);
  });
});

describe("netstat parsing", () => {
  test("listeners with pids; other states, pid 0 and duplicates are dropped", () => {
    const l = parseNetstatListen(fixture("netstat.txt"))!;
    expect(l.map((x) => `${x.pid} ${x.family} ${x.address} ${x.port}`)).toEqual([
      "100 IPv4 0.0.0.0 58386",
      "100 IPv6 :: 58386",
      "200 IPv4 127.0.0.1 3000",
      "200 IPv6 ::1 3000",
      "200 IPv4 127.0.0.1 9229",
      "300 IPv6 :: 3007",
      "400 IPv4 127.0.0.1 8000",
      "500 IPv4 127.0.0.1 5432",
      "600 IPv4 127.0.0.1 4321",
      "700 IPv4 192.168.1.20 9000",
      "250 IPv6 :: 443",
    ]);
    expect(l.every((x) => x.process === "")).toBe(true);
  });
  test("an unknown format gives null, so the scan falls back to lsof", () => {
    expect(parseNetstatListen("")).toBeNull();
    expect(parseNetstatListen("Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)\ntcp4 0 0 *.80 *.* LISTEN\n")).toBeNull();
  });
  test("names from lsof, else from the command line", () => {
    expect(parseLsofNames(fixture("lsof-cwd.txt")).get(300)).toBe("next-server");
    expect(nameFromCommand("/usr/local/bin/caddy run --config x")).toBe("caddy");
    expect(nameFromCommand("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --flag")).toBe("Google Chrome");
    expect(nameFromCommand("next-server (v16.4.6)")).toBe("next-server");
  });
});

describe("ps parsing", () => {
  test("etime forms", () => {
    expect(parseEtime("00:07")).toBe(7);
    expect(parseEtime("45:10")).toBe(2710);
    expect(parseEtime("01:02:03")).toBe(3723);
    expect(parseEtime("2-00:00:00")).toBe(172800);
    expect(parseEtime("10-13:23:36")).toBe(10 * 86400 + 13 * 3600 + 23 * 60 + 36);
    expect(parseEtime("soon")).toBeNull();
  });
  test("pid, uptime and command", () => {
    const m = parsePsInfo(fixture("ps-info.txt"));
    expect(m.get(400)).toEqual({ uptimeS: 7, command: "/usr/bin/python3 -m http.server 8000" });
    expect(m.get(300)?.command).toBe("next-server (v16.4.6)");
    expect(m.size).toBe(7);
  });
});

describe("helpers", () => {
  test("cleanCommand hides secret-looking values and trims", () => {
    expect(cleanCommand("node x.js --api-key=sk-123 --port 3000")).toBe("node x.js --api-key=*** --port 3000");
    expect(cleanCommand("srv --token abc123 -v")).toBe("srv --token *** -v");
    expect(cleanCommand("srv --auth-file=/x --password=p")).toBe("srv --auth-file=*** --password=***");
    expect(cleanCommand("env GITHUB_TOKEN=ghp_x OPENAI_API_KEY=y run")).toBe("env GITHUB_TOKEN=*** OPENAI_API_KEY=*** run");
    expect(cleanCommand("psql postgres://me:secret@localhost/db")).toBe("psql postgres://***@localhost/db");
    expect(cleanCommand("a\u0000b\n  c")).toBe("a b c");
    const long = cleanCommand("x".repeat(500));
    expect(long.length).toBe(240);
    expect(long.endsWith("...")).toBe(true);
  });
  test("loopback addresses", () => {
    for (const a of ["127.0.0.1", "127.0.0.2", "::1", "::ffff:127.0.0.1"]) expect(isLoopback(a)).toBe(true);
    for (const a of ["0.0.0.0", "::", "192.168.1.20", "fe80::1%lo0"]) expect(isLoopback(a)).toBe(false);
  });
  test("findGitRoot walks up and never takes the disk root", () => {
    expect(findGitRoot("/Users/dev/code/shop/apps/web", hasGit)).toBe("/Users/dev/code/shop");
    expect(findGitRoot("/Users/dev/code/shop-wt/feat-cart/apps/api", hasGit)).toBe("/Users/dev/code/shop-wt/feat-cart");
    expect(findGitRoot("/Users/dev/scratch", hasGit)).toBeNull();
    expect(findGitRoot("/", () => true)).toBeNull();
    expect(findGitRoot("relative/path", () => true)).toBeNull();
  });
  test("projectName keeps the worktree parent", () => {
    expect(projectName("/Users/dev/code/shop")).toBe("shop");
    expect(projectName("/Users/dev/code/shop-wt/feat-cart")).toBe("shop-wt/feat-cart");
  });
  test("paneAncestor finds the pane pid up the parent chain and stops on loops", () => {
    const parent = parsePs(fixture("ps-tree.txt"));
    const panes = new Set([180, 720]);
    expect(paneAncestor(200, parent, panes)).toBe(180);
    expect(paneAncestor(180, parent, panes)).toBe(180);
    expect(paneAncestor(300, parent, panes)).toBeNull();
    expect(paneAncestor(400, parent, panes)).toBeNull(); // chain ends at an unknown pid
    expect(paneAncestor(5, new Map([[5, 6], [6, 5]]), panes)).toBeNull();
  });
});

function fixtureGroups() {
  return buildGroups({
    listeners: parseLsofListen(fixture("lsof-listen.txt")),
    cwd: parseLsofCwd(fixture("lsof-cwd.txt")),
    info: parsePsInfo(fixture("ps-info.txt")),
    parent: parsePs(fixture("ps-tree.txt")),
    panes: PANES,
    sessions,
    hasGit,
  });
}

describe("mapping ports to projects", () => {
  const groups = fixtureGroups();
  const byKey = new Map(groups.map((g) => [g.key, g]));
  const row = (port: number) => groups.flatMap((g) => g.rows).find((r) => r.port === port)!;

  test("groups by project, with Other last", () => {
    expect(groups.map((g) => g.label)).toEqual(["blog", "lab", "shop", "shop-wt/feat-cart", "Other"]);
    expect(groups.at(-1)?.other).toBe(true);
    expect(byKey.get("other")?.rows.map((r) => r.port)).toEqual([4321, 8000, 58386]);
  });

  test("a dev server under a tmux pane gets its session and conductor", () => {
    const r = row(3000);
    expect(r.session).toBe("shop-feat-cart");
    expect(r.conductor).toEqual({ slug: "shop", name: "Shop", via: "tmux" });
    expect(r.project).toEqual({ name: "shop-wt/feat-cart", path: "/Users/dev/code/shop-wt/feat-cart", via: "git" });
    expect(r.addresses).toEqual(["127.0.0.1", "::1"]); // IPv4 and IPv6 sockets merge
    expect(r.exposed).toBe(false);
    expect(r.url).toBe("http://localhost:3000");
    expect(r.uptimeS).toBe(3723);
    expect(r.command).toContain("--api-key=***");
    expect(r.command).not.toContain("sk-123456");
    expect(byKey.get("p:/Users/dev/code/shop-wt/feat-cart")?.rows.map((x) => x.port)).toEqual([3000, 9229]);
  });

  test("a server with no tmux parent matches its conductor by folder", () => {
    const r = row(3007);
    expect(r.session).toBeNull();
    expect(r.conductor).toEqual({ slug: "shop", name: "Shop", via: "cwd" });
    expect(r.project?.path).toBe("/Users/dev/code/shop");
    expect(r.addresses).toEqual(["::"]);
    expect(r.exposed).toBe(true);
    expect(r.url).toBe("http://localhost:3007");
  });

  test("no git repo found: the registry path stands in as the project", () => {
    const r = row(5432);
    expect(r.project).toEqual({ name: "blog", path: "/Users/dev/code/blog", via: "registry" });
    expect(r.conductor?.slug).toBe("blog");
    expect(r.command).toContain("PGPASSWORD=***");
  });

  test("a tmux session with no conductor still shows its session", () => {
    const r = row(9000);
    expect(r.session).toBe("lab-1");
    expect(r.conductor).toBeNull();
    expect(r.project?.name).toBe("lab");
    expect(r.exposed).toBe(true);
    expect(r.url).toBeNull(); // bound to one LAN address only: localhost does not reach it
  });

  test("system and unknown processes go to Other; a pid that exited keeps its lsof name", () => {
    const sys = row(58386);
    expect(sys.addresses).toEqual(["0.0.0.0", "::"]);
    expect(sys.exposed).toBe(true);
    expect(sys.project).toBeNull();
    const gone = row(4321);
    expect(gone.cwd).toBeNull();
    expect(gone.uptimeS).toBeNull();
    expect(gone.command).toBe("gone");
    expect(row(8000).project).toBeNull(); // a folder with no repo and no registry entry
  });

  test("runs.md row beats the prefix rule for the session", () => {
    const rows = new Map([["lab-1", { conductor: "blog", slug: "w", branch: "b", tmux: "lab-1", status: "", result: "", updated: "" }]]);
    const g = buildGroups({
      listeners: [{ pid: 700, process: "devserver", family: "IPv4", address: "127.0.0.1", port: 9000 }],
      cwd: new Map(),
      info: new Map(),
      parent: parsePs(fixture("ps-tree.txt")),
      panes: PANES,
      sessions: { ...sessions, rows },
      hasGit,
    });
    expect(g[0].rows[0].conductor).toEqual({ slug: "blog", name: "Blog", via: "tmux" });
    expect(g[0].key).toBe("c:blog");
  });
});

describe("PortsService", () => {
  function deps(over: Partial<PortsDeps> = {}): PortsDeps & { calls: Record<string, number> } {
    const calls: Record<string, number> = { netstat: 0, listen: 0, cwd: 0, psInfo: 0, psTree: 0, panes: 0 };
    return {
      calls,
      netstat: async () => (calls.netstat++, ok(fixture("netstat.txt"))),
      listen: async () => (calls.listen++, ok(fixture("lsof-listen.txt"))),
      cwd: async () => (calls.cwd++, ok(fixture("lsof-cwd.txt"), 1)), // pid 600 exited: lsof exits 1
      psInfo: async () => (calls.psInfo++, ok(fixture("ps-info.txt"))),
      psTree: async () => (calls.psTree++, ok(fixture("ps-tree.txt"))),
      panes: async () => (calls.panes++, PANES),
      sessions: () => sessions,
      hasGit,
      ...over,
    };
  }

  test("builds the report and caches it for a few seconds", async () => {
    const d = deps();
    const s = new PortsService(d, 5000);
    const a = await s.report(1000);
    expect(a.ok).toBe(true);
    expect(a.source).toBe("netstat");
    expect(a.total).toBe(9); // netstat also sees the root process on 443
    expect(a.groups.at(-1)?.label).toBe("Other");
    const rows = a.groups.flatMap((g) => g.rows);
    expect(rows.find((r) => r.port === 3007)?.process).toBe("next-server"); // name from lsof
    expect(rows.find((r) => r.port === 443)?.process).toBe("caddy"); // root: name from ps
    expect(rows.find((r) => r.port === 4321)?.process).toBe("?"); // exited: no name anywhere
    expect(d.calls.listen).toBe(0);
    await s.report(3000);
    expect(d.calls.netstat).toBe(1);
    await s.report(7000);
    expect(d.calls.netstat).toBe(2);
  });

  test("concurrent callers share one scan", async () => {
    const d = deps();
    const s = new PortsService(d);
    await Promise.all([s.report(1), s.report(1), s.report(1)]);
    expect(d.calls.netstat).toBe(1);
    expect(s.scans).toBe(1);
  });

  const noNetstat = { netstat: async () => Promise.reject(new Error("ENOENT")) };

  test("falls back to lsof when netstat fails or its format is unknown", async () => {
    for (const netstat of [noNetstat.netstat, async () => ok("something else")]) {
      const d = deps({ netstat });
      const r = await new PortsService(d).report(1);
      expect(r).toMatchObject({ ok: true, source: "lsof", total: 8 });
      expect(d.calls.listen).toBe(1);
    }
  });

  test("missing netstat and lsof degrade to an empty report with a reason", async () => {
    const s = new PortsService(deps({ ...noNetstat, listen: async () => Promise.reject(new Error("ENOENT")) }));
    const r = await s.report(1);
    expect(r.ok).toBe(false);
    expect(r.groups).toEqual([]);
    expect(r.error).toContain("Neither netstat nor lsof");
  });

  test("a timed-out lsof is reported, not thrown", async () => {
    const s = new PortsService(deps({ ...noNetstat, listen: async () => ({ ok: false, code: -1, stdout: "", stderr: "", timedOut: true }) }));
    expect((await s.report(1)).error).toContain("took too long");
  });

  test("nothing listening is an empty, good report and skips the other lookups", async () => {
    const d = deps({ netstat: async () => ok(fixture("netstat.txt").split("\n").slice(0, 3).join("\n")) });
    const r = await new PortsService(d).report(1);
    expect(r).toMatchObject({ ok: true, error: null, total: 0, groups: [] });
    expect(d.calls.cwd + d.calls.psInfo + d.calls.psTree + d.calls.panes).toBe(0);
  });

  test("failing side lookups still list every port", async () => {
    const boom = async () => Promise.reject(new Error("gone"));
    const s = new PortsService(
      deps({
        cwd: boom,
        psInfo: boom,
        psTree: boom,
        panes: boom,
        sessions: () => {
          throw new Error("bad registry");
        },
        hasGit: () => {
          throw new Error("EPERM");
        },
      }),
    );
    const r = await s.report(1);
    expect(r.ok).toBe(true);
    expect(r.total).toBe(9);
    expect(r.groups.map((g) => g.label)).toEqual(["Other"]);
  });

  test("git checks are cached between scans", async () => {
    let checks = 0;
    const d = deps({ hasGit: (dir) => (checks++, hasGit(dir)) });
    const s = new PortsService(d, 1000, 60_000);
    await s.report(1);
    const first = checks;
    expect(first).toBeGreaterThan(0);
    await s.report(5000);
    expect(checks).toBe(first);
  });
});

describe("exec pid lists", () => {
  test("only positive integer pids, 1 to 500 of them", async () => {
    const { assertPids, CommandRefused } = await import("../src/exec.ts");
    expect(assertPids([1, 22, 333])).toBe("1,22,333");
    expect(() => assertPids([])).toThrow(CommandRefused);
    expect(() => assertPids([0])).toThrow(CommandRefused);
    expect(() => assertPids([-1])).toThrow(CommandRefused);
    expect(() => assertPids([1.5])).toThrow(CommandRefused);
    expect(() => assertPids([Number.NaN])).toThrow(CommandRefused);
    expect(() => assertPids(Array.from({ length: 501 }, (_, i) => i + 1))).toThrow(CommandRefused);
  });
});
