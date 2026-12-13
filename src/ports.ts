// Ports tab: every TCP port that listens on this Mac, with the process behind
// it, its working folder, the project (git repo) and the conductor or tmux
// session it came from.
//
// Strictly read-only. It runs netstat, lsof and ps (through src/exec.ts) and one tmux
// list-panes, and it checks folders for a ".git" entry. It never signals,
// stops or connects to any process or port, and it never sends anything to a
// tmux session. A scan runs only when a page asks (GET /api/ports), and the
// answer is cached for a few seconds and shared between pages.
//
// The listener list comes from netstat: it reads one kernel table, so it stays
// fast even when the LaunchAgent runs at background priority on a busy Mac,
// and it also sees listeners of root processes. "lsof -iTCP" walks every
// process instead; it is the fallback when netstat fails or prints a format
// this parser does not know.

import { existsSync } from "node:fs";
import { basename, dirname } from "node:path";
import { groupSession, type RegistryEntry, type RunRow } from "./conductors.ts";
import { execLsofCwd, execLsofListen, execNetstatTcp, execPs, execPsInfo, type ExecResult } from "./exec.ts";
import { parsePs } from "./layers.ts";
import type { PaneInfo } from "./tmux.ts";
import { groupForCwd } from "./usage.ts";

// lsof prints "*" for a socket on every interface. These are display labels
// for that case only. The viewer itself never binds to them.
const ANY_V4 = "0.0.0.0";
const ANY_V6 = "::";

// ---------------------------------------------------------------------------
// Parsers (pure, tested with fixture output)

export interface Listener {
  pid: number;
  process: string;
  family: "IPv4" | "IPv6";
  address: string; // display form: 127.0.0.1, ::1, 0.0.0.0, ::
  port: number;
}

/** Splits an lsof name like "127.0.0.1:3000", "[::1]:3000" or "*:3000". */
export function splitHostPort(name: string, family: "IPv4" | "IPv6"): { address: string; port: number } | null {
  const i = name.lastIndexOf(":");
  if (i <= 0) return null;
  const port = Number(name.slice(i + 1));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  let host = name.slice(0, i);
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host === "*") host = family === "IPv6" ? ANY_V6 : ANY_V4;
  if (!host) return null;
  return { address: host, port };
}

/** Parses `lsof -F pctn` output for listening sockets. Duplicate lines are dropped. */
export function parseLsofListen(text: string): Listener[] {
  const out: Listener[] = [];
  const seen = new Set<string>();
  let pid = 0;
  let process = "";
  let family: "IPv4" | "IPv6" | null = null;
  for (const line of text.split("\n")) {
    if (!line) continue;
    const tag = line[0];
    const val = line.slice(1);
    if (tag === "p") {
      pid = Number(val) || 0;
      process = "";
      family = null;
    } else if (tag === "c") {
      process = val;
    } else if (tag === "f") {
      family = null;
    } else if (tag === "t") {
      family = val === "IPv6" ? "IPv6" : val === "IPv4" ? "IPv4" : null;
    } else if (tag === "n") {
      if (pid <= 0 || !family) continue;
      // Older lsof versions may add the state: "127.0.0.1:3000 (LISTEN)".
      const hp = splitHostPort(val.replace(/\s*\(.*\)\s*$/, ""), family);
      if (!hp) continue;
      const key = `${pid}|${family}|${hp.address}|${hp.port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ pid, process, family, ...hp });
    }
  }
  return out;
}

/**
 * Parses `netstat -anv -p tcp` output (macOS) into listeners. The process name
 * stays empty here; it comes from lsof or ps later. Returns null when the
 * header has no pid column, so the caller can fall back to lsof.
 */
export function parseNetstatListen(text: string): Listener[] | null {
  const lines = text.split("\n");
  const header = lines.find((l) => /^Proto\s/.test(l));
  if (!header) return null;
  // "Local Address" and "Foreign Address" are two words each in the header.
  const words = header.trim().split(/\s+/);
  const pidWord = words.indexOf("pid");
  if (pidWord < 0 || words.indexOf("Address") < 0) return null;
  const pidCol = pidWord - 2;
  const out: Listener[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const f = line.trim().split(/\s+/);
    if (f.length <= pidCol || f[5] !== "LISTEN" || !/^tcp(4|6|46)$/.test(f[0])) continue;
    const pid = Number(f[pidCol]);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    const family = f[0] === "tcp4" ? "IPv4" : "IPv6";
    const local = f[3];
    const i = local.lastIndexOf(".");
    if (i <= 0) continue;
    const hp = splitHostPort(`${local.slice(0, i)}:${local.slice(i + 1)}`, family);
    if (!hp) continue;
    const key = `${pid}|${family}|${hp.address}|${hp.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ pid, process: "", family, ...hp });
  }
  return out;
}

/** Parses `lsof -a -p ... -d cwd -F pcn` output into pid to folder. */
export function parseLsofCwd(text: string): Map<number, string> {
  const map = new Map<number, string>();
  let pid = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1)) || 0;
    else if (line.startsWith("n") && pid > 0 && line.length > 1) map.set(pid, line.slice(1));
  }
  return map;
}

/** Process names from the same lsof output (the "c" field). */
export function parseLsofNames(text: string): Map<number, string> {
  const map = new Map<number, string>();
  let pid = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1)) || 0;
    else if (line.startsWith("c") && pid > 0 && line.length > 1) map.set(pid, line.slice(1));
  }
  return map;
}

/** A short name from a command line when lsof could not name the process (root processes). */
export function nameFromCommand(cmd: string): string {
  const app = /\/([^/]+)\.app\/Contents\/MacOS\/([^/]+?)(\s+-|$)/.exec(cmd);
  if (app) return app[2];
  const first = cmd.trim().split(/\s+/)[0] ?? "";
  return basename(first) || first;
}

/** ps etime "[[dd-]hh:]mm:ss" to seconds. */
export function parseEtime(s: string): number | null {
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(s.trim());
  if (!m) return null;
  const [, d, h, mm, ss] = m;
  return (Number(d ?? 0) * 24 + Number(h ?? 0)) * 3600 + Number(mm) * 60 + Number(ss);
}

/** Parses `ps -o pid=,etime=,command=` output. */
export function parsePsInfo(text: string): Map<number, { uptimeS: number | null; command: string }> {
  const map = new Map<number, { uptimeS: number | null; command: string }>();
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\S+)\s?(.*)$/.exec(line);
    if (!m) continue;
    map.set(Number(m[1]), { uptimeS: parseEtime(m[2]), command: m[3].trim() });
  }
  return map;
}

const MAX_COMMAND = 240;

/** Hides values that look like secrets and trims a command line for display. */
export function cleanCommand(cmd: string, max = MAX_COMMAND): string {
  let s = cmd
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    // user:password@ in URLs
    .replace(/(\w+:\/\/)[^\s/@:]+:[^\s/@]+@/g, "$1***@")
    // --token=x, --api-key x, -password=x
    .replace(/(--?[\w-]*(?:token|secret|passw(?:or)?d|api[-_]?key|auth|credential)[\w-]*)(=|\s+)(?!-)\S+/gi, "$1$2***")
    // API_KEY=x style environment words
    .replace(/\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|APIKEY)[A-Za-z0-9_]*)=\S+/g, "$1=***");
  s = s.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}

export function isLoopback(addr: string): boolean {
  const a = addr.toLowerCase();
  return a.startsWith("127.") || a === "::1" || a.startsWith("::ffff:127.") || a === "localhost";
}

/** Walks up from cwd to the first folder that holds ".git" (a folder in a repo, a file in a worktree). */
export function findGitRoot(cwd: string, hasGit: (dir: string) => boolean): string | null {
  if (!cwd.startsWith("/")) return null;
  let dir = cwd.replace(/\/+$/, "") || "/";
  for (let i = 0; i < 40; i++) {
    if (dir === "/") return null; // a repo at the disk root is not a project
    if (hasGit(dir)) return dir;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

/** Folder name for a project path; a worktree folder keeps its "<repo>-wt" parent. */
export function projectName(path: string): string {
  const base = basename(path);
  const parent = basename(dirname(path));
  return parent.endsWith("-wt") ? `${parent}/${base}` : base;
}

/** The first tmux pane pid found on the parent chain of pid (pid itself included). */
export function paneAncestor(pid: number, parent: Map<number, number>, panePids: ReadonlySet<number>): number | null {
  let cur = pid;
  const seen = new Set<number>();
  for (let i = 0; i < 64 && cur > 1 && !seen.has(cur); i++) {
    if (panePids.has(cur)) return cur;
    seen.add(cur);
    const up = parent.get(cur);
    if (up === undefined) return null;
    cur = up;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Report

export interface PortRow {
  port: number;
  addresses: string[]; // every address this process listens on for this port
  exposed: boolean; // reachable from other machines (not loopback only)
  url: string | null; // http://localhost:<port> when loopback reaches it
  pid: number;
  process: string;
  command: string; // trimmed, secret-looking values hidden
  cwd: string | null;
  uptimeS: number | null;
  project: { name: string; path: string; via: "git" | "registry" } | null;
  conductor: { slug: string; name: string; via: "tmux" | "cwd" } | null;
  session: string | null; // tmux session name, when the process runs under a pane
}

export interface PortGroup {
  key: string;
  label: string;
  path: string | null;
  conductor: string | null;
  other: boolean; // system and unknown processes
  rows: PortRow[];
}

export interface PortsReport {
  at: number;
  ok: boolean;
  error: string | null; // plain text for the page
  source: "netstat" | "lsof" | null; // where the listener list came from
  scanMs: number;
  total: number;
  groups: PortGroup[];
}

export interface SessionMap {
  rows: Map<string, RunRow>;
  slugs: string[];
  registry: Map<string, RegistryEntry>;
}

export interface BuildInput {
  listeners: Listener[];
  cwd: Map<number, string>;
  info: Map<number, { uptimeS: number | null; command: string }>;
  /** Process names by pid, for listeners that came without one (netstat). */
  names?: Map<number, string>;
  parent: Map<number, number>;
  panes: readonly Pick<PaneInfo, "panePid" | "sessionName">[];
  sessions: SessionMap;
  hasGit: (dir: string) => boolean;
}

/** Joins the scan parts into groups. Pure, so tests can feed fixtures. */
export function buildGroups(input: BuildInput): PortGroup[] {
  const { listeners, cwd, info, parent, panes, sessions, hasGit } = input;
  const names = input.names ?? new Map<number, string>();
  const sessionByPid = new Map<number, string>();
  for (const p of panes) if (p.panePid > 0) sessionByPid.set(p.panePid, p.sessionName);
  const panePids = new Set(sessionByPid.keys());
  const gitCache = new Map<string, string | null>();
  const gitRoot = (dir: string) => {
    if (!gitCache.has(dir)) gitCache.set(dir, findGitRoot(dir, hasGit));
    return gitCache.get(dir) ?? null;
  };

  // One row per process and port; IPv4 and IPv6 sockets of one server merge.
  const rows = new Map<string, PortRow>();
  for (const l of listeners) {
    const key = `${l.pid}:${l.port}`;
    let row = rows.get(key);
    if (!row) {
      const dir = cwd.get(l.pid) ?? null;
      const ps = info.get(l.pid);
      const pane = paneAncestor(l.pid, parent, panePids);
      const session = pane !== null ? (sessionByPid.get(pane) ?? null) : null;

      let conductor: PortRow["conductor"] = null;
      if (session) {
        const g = groupSession(session, sessions.rows, sessions.slugs);
        if (g.conductor) conductor = { slug: g.conductor, name: sessions.registry.get(g.conductor)?.name ?? g.conductor, via: "tmux" };
      }
      const usable = dir && dir !== "/" ? dir : null;
      if (!conductor && usable) {
        const g = groupForCwd(usable, sessions.registry);
        if (g.conductor) conductor = { slug: g.conductor, name: g.label, via: "cwd" };
      }

      let project: PortRow["project"] = null;
      const root = usable ? gitRoot(usable) : null;
      if (root) project = { name: projectName(root), path: root, via: "git" };
      else if (usable && conductor?.via === "cwd") {
        const path = registryPathFor(usable, sessions.registry.get(conductor.slug));
        if (path) project = { name: projectName(path), path, via: "registry" };
      }

      row = {
        port: l.port,
        addresses: [],
        exposed: false,
        url: null,
        pid: l.pid,
        process: (l.process || names.get(l.pid) || (ps?.command ? nameFromCommand(ps.command) : "") || "?").slice(0, 80),
        command: cleanCommand(ps?.command || l.process || names.get(l.pid) || ""),
        cwd: dir,
        uptimeS: ps?.uptimeS ?? null,
        project,
        conductor,
        session,
      };
      rows.set(key, row);
    }
    if (!row.addresses.includes(l.address)) row.addresses.push(l.address);
  }

  const groups = new Map<string, PortGroup>();
  for (const row of rows.values()) {
    row.addresses.sort((a, b) => Number(isLoopback(b)) - Number(isLoopback(a)) || (a < b ? -1 : a > b ? 1 : 0));
    row.exposed = row.addresses.some((a) => !isLoopback(a));
    const reachable = row.addresses.some((a) => isLoopback(a) || a === ANY_V4 || a === ANY_V6);
    row.url = reachable ? `http://localhost:${row.port}` : null;

    let key: string;
    let label: string;
    let path: string | null = null;
    let other = false;
    if (row.project) {
      key = `p:${row.project.path}`;
      label = row.project.name;
      path = row.project.path;
    } else if (row.conductor) {
      key = `c:${row.conductor.slug}`;
      label = row.conductor.name;
    } else {
      key = "other";
      label = "Other";
      other = true;
    }
    let g = groups.get(key);
    if (!g) {
      g = { key, label, path, conductor: row.conductor?.slug ?? null, other, rows: [] };
      groups.set(key, g);
    }
    if (!g.conductor && row.conductor) g.conductor = row.conductor.slug;
    g.rows.push(row);
  }

  const list = [...groups.values()];
  for (const g of list) g.rows.sort((a, b) => a.port - b.port || a.pid - b.pid);
  list.sort((a, b) => Number(a.other) - Number(b.other) || a.label.localeCompare(b.label));
  return list;
}

/** The registry path (main or extra repo, or a "-wt" worktree folder of one) that holds dir. */
function registryPathFor(dir: string, e: RegistryEntry | undefined): string | null {
  if (!e) return null;
  let best: string | null = null;
  for (const raw of [e.path, ...e.extraPaths]) {
    const p = raw?.replace(/\/+$/, "");
    if (!p) continue;
    let hit: string | null = null;
    if (dir === p || dir.startsWith(`${p}/`)) hit = p;
    else if (dir.startsWith(`${p}-wt/`)) hit = `${p}-wt/${dir.slice(p.length + 4).split("/")[0]}`;
    if (hit && (!best || hit.length > best.length)) best = hit;
  }
  return best;
}

// ---------------------------------------------------------------------------
// Service

export interface PortsDeps {
  netstat: () => Promise<ExecResult>;
  listen: () => Promise<ExecResult>;
  cwd: (pids: number[]) => Promise<ExecResult>;
  psInfo: (pids: number[]) => Promise<ExecResult>;
  psTree: () => Promise<ExecResult>;
  /** tmux panes; an empty list when tmux is not running. */
  panes: () => Promise<readonly Pick<PaneInfo, "panePid" | "sessionName">[]>;
  sessions: () => SessionMap;
  hasGit: (dir: string) => boolean;
}

export const defaultPortsDeps = (panes: PortsDeps["panes"], sessions: PortsDeps["sessions"]): PortsDeps => ({
  netstat: () => execNetstatTcp(),
  listen: () => execLsofListen(),
  cwd: (pids) => execLsofCwd(pids),
  psInfo: (pids) => execPsInfo(pids),
  psTree: () => execPs(),
  panes,
  sessions,
  hasGit: (dir) => existsSync(`${dir}/.git`),
});

const safe = async (f: () => Promise<ExecResult>): Promise<ExecResult | null> => {
  try {
    return await f();
  } catch {
    return null; // the binary is missing or the pid list was refused
  }
};

export class PortsService {
  private last: PortsReport | null = null;
  private inflight: Promise<PortsReport> | null = null;
  // Git roots change rarely; keep a found answer for a few minutes.
  private gitCache = new Map<string, { at: number; has: boolean }>();
  scans = 0;

  constructor(
    private readonly deps: PortsDeps,
    private readonly cacheMs = 5000,
    private readonly gitCacheMs = 5 * 60_000,
  ) {}

  /** The cached report when fresh, else a new scan. Concurrent callers share one scan. */
  async report(now = Date.now()): Promise<PortsReport> {
    if (this.last && now - this.last.at < this.cacheMs) return this.last;
    if (this.inflight) return this.inflight;
    this.inflight = this.scan(now).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private hasGit(dir: string, now: number): boolean {
    const c = this.gitCache.get(dir);
    if (c && now - c.at < this.gitCacheMs) return c.has;
    let has = false;
    try {
      has = this.deps.hasGit(dir);
    } catch {
      has = false;
    }
    this.gitCache.set(dir, { at: now, has });
    if (this.gitCache.size > 2000) this.gitCache.clear();
    return has;
  }

  private async scan(now: number): Promise<PortsReport> {
    const t0 = performance.now();
    this.scans++;
    let source: PortsReport["source"] = null;
    const done = (groups: PortGroup[], error: string | null): PortsReport => {
      this.last = {
        at: now,
        ok: error === null,
        error,
        source,
        scanMs: Math.round(performance.now() - t0),
        total: groups.reduce((n, g) => n + g.rows.length, 0),
        groups,
      };
      return this.last;
    };

    let listeners: Listener[] | null = null;
    const ns = await safe(this.deps.netstat);
    if (ns?.ok) listeners = parseNetstatListen(ns.stdout);
    if (listeners) source = "netstat";
    else {
      source = "lsof";
      const res = await safe(this.deps.listen);
      if (!res) return done([], "Neither netstat nor lsof could run on this Mac, so the ports cannot be listed.");
      if (res.timedOut) return done([], "lsof took too long and was stopped. Trying again soon.");
      // lsof exits 1 when nothing listens; any output still counts.
      listeners = parseLsofListen(res.stdout);
      if (!res.ok && listeners.length === 0 && res.stderr.trim()) return done([], "lsof failed, so the ports cannot be listed.");
    }
    if (listeners.length === 0) return done([], null);

    const pids = [...new Set(listeners.map((l) => l.pid))].slice(0, 500);
    // A pid that exits during the scan just loses its folder or command.
    const [cwdRes, infoRes, treeRes, panes] = await Promise.all([
      safe(() => this.deps.cwd(pids)),
      safe(() => this.deps.psInfo(pids)),
      safe(this.deps.psTree),
      this.deps.panes().catch(() => []),
    ]);
    let sessions: SessionMap;
    try {
      sessions = this.deps.sessions();
    } catch {
      sessions = { rows: new Map(), slugs: [], registry: new Map() };
    }
    const groups = buildGroups({
      listeners,
      cwd: cwdRes ? parseLsofCwd(cwdRes.stdout) : new Map(),
      names: cwdRes ? parseLsofNames(cwdRes.stdout) : new Map(),
      info: infoRes ? parsePsInfo(infoRes.stdout) : new Map(),
      parent: treeRes ? parsePs(treeRes.stdout) : new Map(),
      panes,
      sessions,
      hasGit: (dir) => this.hasGit(dir, now),
    });
    return done(groups, null);
  }
}
