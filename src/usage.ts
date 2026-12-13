// Claude Code usage from the local transcripts in ~/.claude/projects.
//
// Strictly read-only: this file only lists folders, reads file sizes and reads
// file bytes (Bun.file slices). It never writes, moves or locks anything under
// ~/.claude, and it reads no credentials. tests/source-scan.test.ts checks that.
//
// Cost: the first scan reads the transcripts changed in the retention window
// once. Later scans read only the bytes appended since the last scan (each
// file's offset is kept), at most once per refresh interval, and only when a
// page asks (the page polls /api/usage). With no page open, nothing runs.
//
// The numbers are estimates. Max plan limits are not in the local logs: the
// page compares the current 5 hour window with your own peak instead.

import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { costOf, normalizeModel, priceFor, type TokenCounts } from "./pricing.ts";
import type { RegistryEntry } from "./conductors.ts";

export const HOUR_MS = 3600_000;
export const DAY_MS = 24 * HOUR_MS;
export const BLOCK_MS = 5 * HOUR_MS;
// A file with no change for this long is not being written any more.
const SETTLED_MS = 2 * 60_000;

export interface UsageRecord {
  at: number; // ms
  model: string;
  fast: boolean;
  t: TokenCounts;
  cost: number | null;
  session: string; // Claude session id (the transcript file name)
  cwd: string;
}

export interface ParsedLine {
  key: string; // message id plus request id; one API reply is split over several lines
  at: number;
  model: string;
  fast: boolean;
  t: TokenCounts;
  cwd: string;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/** Usage from one transcript line, or null when the line holds none. */
export function parseUsageLine(line: string): ParsedLine | null {
  // Cheap checks first: most lines are tool output, prompts or metadata.
  if (!line.includes('"usage"') || !line.includes('"assistant"')) return null;
  let d: Record<string, unknown>;
  try {
    d = JSON.parse(line);
  } catch {
    return null;
  }
  if (!d || d.type !== "assistant") return null;
  const m = d.message as Record<string, unknown> | undefined;
  const u = m?.usage as Record<string, unknown> | undefined;
  if (!m || !u || typeof u !== "object") return null;
  const model = typeof m.model === "string" ? m.model : "";
  if (!model || model === "<synthetic>") return null;
  const at = Date.parse(String(d.timestamp ?? ""));
  if (!Number.isFinite(at)) return null;
  const cc = (u.cache_creation ?? {}) as Record<string, unknown>;
  const write = num(u.cache_creation_input_tokens);
  const w1h = Math.min(write, num(cc.ephemeral_1h_input_tokens));
  const t: TokenCounts = {
    input: num(u.input_tokens),
    output: num(u.output_tokens),
    cacheRead: num(u.cache_read_input_tokens),
    cacheWrite1h: w1h,
    cacheWrite5m: write - w1h,
  };
  if (t.input + t.output + t.cacheRead + write === 0) return null;
  const id = typeof m.id === "string" ? m.id : "";
  const req = typeof d.requestId === "string" ? d.requestId : "";
  const key = id || req ? `${id}:${req}` : `uuid:${String(d.uuid ?? line.length + ":" + at)}`;
  return { key, at, model, fast: u.speed === "fast", t, cwd: typeof d.cwd === "string" ? d.cwd : "" };
}

/** The folder name Claude Code uses under ~/.claude/projects for a working directory. */
export function projectDirFor(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9-]/g, "-");
}

interface FileState {
  offset: number; // bytes read up to the end of the last whole line
  size: number;
  mtimeMs: number;
  ino: number;
  session: string;
  projectDir: string;
}

export interface ScanStats {
  at: number;
  ms: number;
  files: number; // transcript files in the window
  readFiles: number; // files with new bytes this scan
  bytes: number; // bytes read this scan
  records: number;
}

export interface ScannerOptions {
  root: string;
  retainMs?: number;
  chunkBytes?: number;
}

/** Incremental, read-only reader of the transcript files. */
export class UsageScanner {
  readonly root: string;
  private readonly retainMs: number;
  private readonly chunkBytes: number;
  private files = new Map<string, FileState>();
  private seen = new Map<string, number>(); // dedupe key to record time
  private recs: UsageRecord[] = [];
  private sorted = true;
  last: ScanStats | null = null;
  first: ScanStats | null = null;

  constructor(opts: ScannerOptions) {
    this.root = opts.root;
    this.retainMs = opts.retainMs ?? 15 * DAY_MS;
    this.chunkBytes = opts.chunkBytes ?? 1024 * 1024;
  }

  records(): UsageRecord[] {
    if (!this.sorted) {
      this.recs.sort((a, b) => a.at - b.at);
      this.sorted = true;
    }
    return this.recs;
  }

  /** The newest transcript in a project folder: the brief's fallback join for a tmux pane. */
  newestSession(projectDir: string): { session: string; mtimeMs: number } | null {
    let best: FileState | null = null;
    for (const f of this.files.values()) {
      if (f.projectDir !== projectDir || f.session.length === 0) continue;
      if (!best || f.mtimeMs > best.mtimeMs) best = f;
    }
    return best ? { session: best.session, mtimeMs: best.mtimeMs } : null;
  }

  private list(cutoff: number): { path: string; session: string; projectDir: string; size: number; mtimeMs: number; ino: number }[] {
    const out: { path: string; session: string; projectDir: string; size: number; mtimeMs: number; ino: number }[] = [];
    let projects: string[] = [];
    try {
      projects = readdirSync(this.root, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      return out;
    }
    const add = (path: string, session: string, projectDir: string) => {
      try {
        const st = statSync(path);
        if (st.isFile() && st.mtimeMs >= cutoff) out.push({ path, session, projectDir, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino });
      } catch {
        // removed between list and stat
      }
    };
    for (const p of projects) {
      const dir = join(this.root, p);
      let names: import("node:fs").Dirent[] = [];
      try {
        names = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const n of names) {
        if (n.isFile() && n.name.endsWith(".jsonl")) {
          add(join(dir, n.name), n.name.slice(0, -6), p);
        } else if (n.isDirectory() && /^[0-9a-f-]{8,}$/i.test(n.name)) {
          // Subagent transcripts count for the session that started them.
          const sub = join(dir, n.name, "subagents");
          let st;
          try {
            st = statSync(sub);
          } catch {
            continue;
          }
          if (!st.isDirectory() || st.mtimeMs < cutoff) continue;
          let subs: string[] = [];
          try {
            subs = readdirSync(sub).filter((x) => x.endsWith(".jsonl"));
          } catch {
            continue;
          }
          for (const s of subs) add(join(sub, s), n.name, p);
        }
      }
    }
    return out;
  }

  /** Reads new bytes from every transcript changed in the window. */
  async refresh(now = Date.now()): Promise<ScanStats> {
    const t0 = performance.now();
    const cutoff = now - this.retainMs;
    const listed = this.list(cutoff);
    const alive = new Set<string>();
    let readFiles = 0;
    let bytes = 0;
    for (const f of listed) {
      alive.add(f.path);
      let st = this.files.get(f.path);
      if (!st || st.ino !== f.ino || f.size < st.offset) {
        // New file, or replaced or cut short: read it from the start. The
        // dedupe keys stop a reply from being counted twice.
        st = { offset: 0, size: 0, mtimeMs: 0, ino: f.ino, session: f.session, projectDir: f.projectDir };
        this.files.set(f.path, st);
      }
      st.mtimeMs = f.mtimeMs;
      st.size = f.size;
      if (f.size <= st.offset) continue;
      readFiles++;
      bytes += await this.readFrom(f.path, st, f.size, cutoff, now - f.mtimeMs > SETTLED_MS);
    }
    for (const k of this.files.keys()) if (!alive.has(k)) this.files.delete(k);
    this.prune(cutoff);
    const stats: ScanStats = { at: now, ms: Math.round(performance.now() - t0), files: listed.length, readFiles, bytes, records: this.recs.length };
    this.last = stats;
    this.first ??= stats;
    return stats;
  }

  private async readFrom(path: string, st: FileState, size: number, cutoff: number, settled: boolean): Promise<number> {
    let pos = st.offset;
    let carry: Buffer | null = null;
    let read = 0;
    while (pos < size) {
      const end = Math.min(size, pos + this.chunkBytes);
      let buf: Buffer;
      try {
        buf = Buffer.from(await Bun.file(path).slice(pos, end).arrayBuffer());
      } catch {
        return read;
      }
      if (buf.length === 0) break;
      read += buf.length;
      pos += buf.length;
      const all: Buffer = carry ? Buffer.concat([carry, buf]) : buf;
      const nl = all.lastIndexOf(10);
      if (nl === -1) {
        carry = all; // one long line: keep reading
        continue;
      }
      this.ingest(all.toString("utf8", 0, nl), st, cutoff);
      carry = nl + 1 < all.length ? all.subarray(nl + 1) : null;
      st.offset = pos - (carry ? carry.length : 0);
      // Let the server answer other requests between chunks.
      await Bun.sleep(0);
    }
    // A last line without its new line is usually still being written: read it
    // next time. In a file that has not changed for a while it is complete.
    if (carry && settled) {
      this.ingest(carry.toString("utf8"), st, cutoff);
      st.offset = pos;
    }
    return read;
  }

  private ingest(text: string, st: FileState, cutoff: number): void {
    for (const line of text.split("\n")) {
      const p = parseUsageLine(line);
      if (!p || p.at < cutoff || this.seen.has(p.key)) continue;
      this.seen.set(p.key, p.at);
      if (this.recs.length > 0 && p.at < this.recs[this.recs.length - 1].at) this.sorted = false;
      this.recs.push({ at: p.at, model: p.model, fast: p.fast, t: p.t, cost: costOf(p.model, p.t, p.fast), session: st.session, cwd: p.cwd });
    }
  }

  private prune(cutoff: number): void {
    if (this.recs.length === 0 || this.records()[0].at >= cutoff) return;
    this.recs = this.recs.filter((r) => r.at >= cutoff);
    for (const [k, at] of this.seen) if (at < cutoff) this.seen.delete(k);
  }
}

// ---------------------------------------------------------------------------
// Summary

export interface Totals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  tokens: number;
  cost: number;
  unpriced: number; // tokens of models with no price
  calls: number;
}

export const emptyTotals = (): Totals => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0, cost: 0, unpriced: 0, calls: 0 });

export function addTo(t: Totals, r: UsageRecord): void {
  const w = r.t.cacheWrite5m + r.t.cacheWrite1h;
  const all = r.t.input + r.t.output + r.t.cacheRead + w;
  t.input += r.t.input;
  t.output += r.t.output;
  t.cacheRead += r.t.cacheRead;
  t.cacheWrite += w;
  t.tokens += all;
  t.calls++;
  if (r.cost === null) t.unpriced += all;
  else t.cost += r.cost;
}

export function mergeTotals(into: Totals, t: Totals): void {
  for (const k of Object.keys(into) as (keyof Totals)[]) into[k] += t[k];
}

export function sum(records: Iterable<UsageRecord>): Totals {
  const t = emptyTotals();
  for (const r of records) addTo(t, r);
  return t;
}

export interface Block {
  start: number; // ms, the hour of the first reply
  end: number; // start plus 5 hours: when this window resets
  lastAt: number;
  totals: Totals;
}

/**
 * 5 hour windows the way ccusage estimates them: a window starts at the hour
 * of the first reply after a quiet gap, and lasts 5 hours. A reply after the
 * window ended, or after 5 quiet hours, starts a new one. records: sorted by time.
 */
export function buildBlocks(records: readonly UsageRecord[]): Block[] {
  const blocks: Block[] = [];
  let cur: Block | null = null;
  for (const r of records) {
    if (!cur || r.at >= cur.end || r.at - cur.lastAt >= BLOCK_MS) {
      const start = Math.floor(r.at / HOUR_MS) * HOUR_MS;
      cur = { start, end: start + BLOCK_MS, lastAt: r.at, totals: emptyTotals() };
      blocks.push(cur);
    }
    cur.lastAt = r.at;
    addTo(cur.totals, r);
  }
  return blocks;
}

/** The window that is still open at now, if any. */
export function activeBlock(blocks: readonly Block[], now: number): Block | null {
  const b = blocks[blocks.length - 1];
  return b && now < b.end && now - b.lastAt < BLOCK_MS ? b : null;
}

/** Local calendar day "YYYY-MM-DD". */
export function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function startOfDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export interface WeekAnchor {
  day: number; // 0 Sunday to 6 Saturday, local time
  hour: number;
  minute: number;
}

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** Parses "thu 09:00" (local time). Bad text gives null. */
export function parseWeekAnchor(text: string | undefined | null): WeekAnchor | null {
  const m = /^\s*([a-z]{3})[a-z]*\s+(\d{1,2}):(\d{2})\s*$/i.exec(text ?? "");
  if (!m) return null;
  const day = DAYS.indexOf(m[1].toLowerCase());
  const hour = Number(m[2]);
  const minute = Number(m[3]);
  if (day < 0 || hour > 23 || minute > 59) return null;
  return { day, hour, minute };
}

/** The last time the anchor passed, at or before now (local time). */
export function lastWeekStart(a: WeekAnchor, now: number): number {
  const d = new Date(now);
  d.setHours(a.hour, a.minute, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() - a.day + 7) % 7));
  if (d.getTime() > now) d.setDate(d.getDate() - 7);
  return d.getTime();
}

export interface LiveClaude {
  session: string; // tmux session name
  conductor: string | null;
  paneId: string;
  cwd: string | null; // pane_current_path
  agentSession: string | null; // from claude agents --json
}

export interface Group {
  key: string;
  label: string;
  conductor: string | null;
}

/**
 * Which conductor a working directory belongs to: the registry entry with the
 * longest path that is the directory itself, a parent, or a sibling worktree
 * folder ("<repo>-wt/<name>"). Else the last two folder names.
 */
export function groupForCwd(cwd: string, registry: Map<string, RegistryEntry>): Group {
  let best: RegistryEntry | null = null;
  let bestLen = 0;
  for (const e of registry.values()) {
    for (const raw of [e.path, ...(e.extraPaths ?? [])]) {
      if (!raw) continue;
      const p = raw.replace(/\/+$/, "");
      if (!p) continue;
      if ((cwd === p || cwd.startsWith(`${p}/`) || cwd.startsWith(`${p}-wt/`)) && p.length > bestLen) {
        best = e;
        bestLen = p.length;
      }
    }
  }
  if (best) return { key: `c:${best.slug}`, label: best.name, conductor: best.slug };
  // Throwaway work folders (scratchpads, /tmp) would each get their own row.
  if (/^\/(private\/)?(tmp|var\/folders)\//.test(cwd) || /\/(scratchpad|\.?tmp)(\/|$)/.test(cwd)) {
    return { key: "t:temp", label: "Temporary and scratch folders", conductor: null };
  }
  const parts = cwd.split("/").filter(Boolean);
  const label = parts.slice(-2).join("/") || "(unknown folder)";
  return { key: `d:${cwd}`, label, conductor: null };
}

export interface UsageReport {
  at: number;
  estimate: true;
  window: {
    active: boolean;
    start: number | null;
    resetAt: number | null;
    lastAt: number | null;
    totals: Totals;
    perHour: number | null; // cost per hour so far in this window
    projected: number | null; // cost at this pace by the reset
    peak: { start: number; cost: number; tokens: number } | null; // biggest window in the last 7 days, this one excluded
    ofPeak: number | null; // this window's cost divided by the peak's
    models: { model: string; cost: number; tokens: number }[];
  };
  week: {
    mode: "rolling" | "anchored";
    start: number;
    resetAt: number | null;
    totals: Totals;
    previous: Totals; // the 7 days before
    windows: number; // 5 hour windows that overlap this week
  };
  days: ({ date: string } & Totals)[]; // newest first
  groups: { key: string; label: string; conductor: string | null; window: Totals; today: Totals; week: Totals; sessions: number; lastAt: number }[];
  sessions: {
    session: string;
    conductor: string | null;
    claudeSession: string | null;
    via: "agents" | "folder" | "folder, shared" | "none";
    window: Totals;
    today: Totals;
    week: Totals;
    lastAt: number | null;
    model: string | null;
  }[];
  unknownModels: string[];
  estimatedModels: string[];
  scan: ScanStats | null;
  firstScan: ScanStats | null;
}

export interface SummaryOptions {
  registry: Map<string, RegistryEntry>;
  live: LiveClaude[];
  weekAnchor: WeekAnchor | null;
  days?: number;
  maxGroups?: number;
  newestSession?: (projectDir: string) => { session: string } | null;
}

/** Everything the usage panel shows, from sorted records. */
export function summarize(records: readonly UsageRecord[], now: number, opts: SummaryOptions): Omit<UsageReport, "scan" | "firstScan"> {
  const blocks = buildBlocks(records);
  const act = activeBlock(blocks, now);
  const weekAgo = now - 7 * DAY_MS;
  let peak: Block | null = null;
  for (const b of blocks) {
    if (b === act || b.end <= weekAgo) continue;
    if (!peak || b.totals.cost > peak.totals.cost) peak = b;
  }
  // The real session start (from Claude's reset time) wins over the estimate.
  const winStart = act ? act.start : null;
  const inWin = (r: UsageRecord) => winStart !== null && r.at >= winStart;

  const models = new Map<string, { cost: number; tokens: number }>();
  if (act) {
    for (const r of records) {
      if (!inWin(r)) continue;
      const m = models.get(normalizeModel(r.model)) ?? { cost: 0, tokens: 0 };
      m.cost += r.cost ?? 0;
      m.tokens += r.t.input + r.t.output + r.t.cacheRead + r.t.cacheWrite5m + r.t.cacheWrite1h;
      models.set(normalizeModel(r.model), m);
    }
  }
  const elapsedH = act ? Math.max((now - act.start) / HOUR_MS, 0.25) : 0;

  // Week: anchored to the real weekly reset if it is set, else the last 7 days.
  const wStart = opts.weekAnchor ? lastWeekStart(opts.weekAnchor, now) : weekAgo;
  const week = emptyTotals();
  const prev = emptyTotals();
  for (const r of records) {
    if (r.at >= wStart) addTo(week, r);
    else if (r.at >= wStart - 7 * DAY_MS) addTo(prev, r);
  }

  // Days, local time, newest first.
  const nDays = opts.days ?? 14;
  const dayMap = new Map<string, Totals>();
  const today0 = startOfDay(now);
  for (let i = 0; i < nDays; i++) {
    const d = new Date(today0);
    d.setDate(d.getDate() - i);
    dayMap.set(dayKey(d.getTime()), emptyTotals());
  }
  for (const r of records) {
    const t = dayMap.get(dayKey(r.at));
    if (t) addTo(t, r);
  }

  // Conductor or folder groups.
  const groupCache = new Map<string, Group>();
  const groupOf = (cwd: string) => {
    let g = groupCache.get(cwd);
    if (!g) {
      g = groupForCwd(cwd, opts.registry);
      groupCache.set(cwd, g);
    }
    return g;
  };
  type G = UsageReport["groups"][number] & { ids: Set<string> };
  const groups = new Map<string, G>();
  const bySession = new Map<string, UsageRecord[]>();
  for (const r of records) {
    const list = bySession.get(r.session) ?? [];
    list.push(r);
    bySession.set(r.session, list);
    if (r.at < weekAgo) continue;
    const g0 = groupOf(r.cwd);
    let g = groups.get(g0.key);
    if (!g) {
      g = { ...g0, window: emptyTotals(), today: emptyTotals(), week: emptyTotals(), sessions: 0, lastAt: 0, ids: new Set() };
      groups.set(g0.key, g);
    }
    addTo(g.week, r);
    if (r.at >= today0) addTo(g.today, r);
    if (inWin(r)) addTo(g.window, r);
    g.ids.add(r.session);
    g.lastAt = Math.max(g.lastAt, r.at);
  }
  let groupList = [...groups.values()]
    .map(({ ids, ...g }) => ({ ...g, sessions: ids.size }))
    .sort((a, b) => b.window.cost - a.window.cost || b.week.cost - a.week.cost);
  // Keep the list short: conductors first, then the biggest folders, then one row for the rest.
  const maxGroups = opts.maxGroups ?? 15;
  if (groupList.length > maxGroups) {
    const keep = groupList.slice(0, maxGroups - 1);
    const rest = groupList.slice(maxGroups - 1);
    const other = { key: "rest", label: `${rest.length} other folders`, conductor: null, window: emptyTotals(), today: emptyTotals(), week: emptyTotals(), sessions: 0, lastAt: 0 };
    for (const g of rest) {
      for (const k of ["window", "today", "week"] as const) mergeTotals(other[k], g[k]);
      other.sessions += g.sessions;
      other.lastAt = Math.max(other.lastAt, g.lastAt);
    }
    groupList = [...keep, other];
  }

  // Live tmux sessions: claude agents gives the exact session id; else the
  // newest transcript in the pane's folder (ambiguous when panes share a folder).
  const folderCount = new Map<string, number>();
  for (const l of opts.live) if (!l.agentSession && l.cwd) folderCount.set(l.cwd, (folderCount.get(l.cwd) ?? 0) + 1);
  const sessions = opts.live.map((l) => {
    let id: string | null = null;
    let via: UsageReport["sessions"][number]["via"] = "none";
    if (l.agentSession) {
      id = l.agentSession;
      via = "agents";
    } else if (l.cwd && opts.newestSession) {
      const n = opts.newestSession(projectDirFor(l.cwd));
      if (n) {
        id = n.session;
        via = (folderCount.get(l.cwd) ?? 0) > 1 ? "folder, shared" : "folder";
      }
    }
    const list = id ? (bySession.get(id) ?? []) : [];
    const win = emptyTotals();
    const today = emptyTotals();
    const wk = emptyTotals();
    for (const r of list) {
      if (r.at < weekAgo) continue;
      addTo(wk, r);
      if (r.at >= today0) addTo(today, r);
      if (inWin(r)) addTo(win, r);
    }
    const lastR = list.length ? list[list.length - 1] : null;
    return {
      session: l.session,
      conductor: l.conductor,
      claudeSession: id,
      via,
      window: win,
      today,
      week: wk,
      lastAt: lastR ? lastR.at : null,
      model: lastR ? normalizeModel(lastR.model) : null,
    };
  });
  sessions.sort((a, b) => b.window.cost - a.window.cost || b.today.cost - a.today.cost || a.session.localeCompare(b.session));

  const unknown = new Set<string>();
  const estimated = new Set<string>();
  for (const r of records) {
    const p = priceFor(r.model);
    if (!p) unknown.add(normalizeModel(r.model));
    else if (!p.exact) estimated.add(normalizeModel(r.model));
  }

  return {
    at: now,
    estimate: true,
    window: {
      active: act !== null,
      start: act?.start ?? null,
      resetAt: act?.end ?? null,
      lastAt: act?.lastAt ?? null,
      totals: act ? act.totals : emptyTotals(),
      perHour: act ? act.totals.cost / elapsedH : null,
      projected: act ? (act.totals.cost / elapsedH) * 5 : null,
      peak: peak ? { start: peak.start, cost: peak.totals.cost, tokens: peak.totals.tokens } : null,
      ofPeak: act && peak && peak.totals.cost > 0 ? act.totals.cost / peak.totals.cost : null,
      models: [...models].map(([model, v]) => ({ model, ...v })).sort((a, b) => b.cost - a.cost),
    },
    week: {
      mode: opts.weekAnchor ? "anchored" : "rolling",
      start: wStart,
      resetAt: opts.weekAnchor ? wStart + 7 * DAY_MS : null,
      totals: week,
      previous: prev,
      windows: blocks.filter((b) => b.end > wStart).length,
    },
    days: [...dayMap].map(([date, t]) => ({ date, ...t })),
    groups: groupList,
    sessions,
    unknownModels: [...unknown].sort(),
    estimatedModels: [...estimated].sort(),
  };
}

// ---------------------------------------------------------------------------
// Service: refreshes on demand, at most once per interval, one scan at a time.

export interface UsageServiceOptions {
  scanner: UsageScanner;
  registry: () => Map<string, RegistryEntry>;
  live: () => Promise<LiveClaude[]>;
  weekAnchor?: WeekAnchor | null;
  refreshMs?: number;
}

export class UsageService {
  private inflight: Promise<UsageReport> | null = null;
  private lastReport: UsageReport | null = null;
  private readonly refreshMs: number;

  constructor(private readonly opts: UsageServiceOptions) {
    this.refreshMs = opts.refreshMs ?? 45_000;
  }

  async report(now = Date.now()): Promise<UsageReport> {
    if (this.lastReport && now - this.lastReport.at < this.refreshMs) return this.lastReport;
    if (this.inflight) return this.inflight;
    this.inflight = this.build(now).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async build(now: number): Promise<UsageReport> {
    const scan = await this.opts.scanner.refresh(now);
    let live: LiveClaude[] = [];
    try {
      live = await this.opts.live();
    } catch {
      live = [];
    }
    const s = summarize(this.opts.scanner.records(), now, {
      registry: this.opts.registry(),
      live,
      weekAnchor: this.opts.weekAnchor ?? null,
      newestSession: (d) => this.opts.scanner.newestSession(d),
    });
    this.lastReport = { ...s, scan, firstScan: this.opts.scanner.first };
    return this.lastReport;
  }
}
