// Conductor data: the registry copy (slug to project) and each conductor's
// runs.md table. Read-only. The viewer never edits these files.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export interface RegistryEntry {
  slug: string;
  name: string;
  path: string | null;
  repo: string | null;
  /** Mac paths of the conductor's other repos ("extra_repos"), for the usage panel. */
  extraPaths: string[];
}

/** Parses the fleet registry JSON (an array of {slug, name, path, repo}). Bad entries are skipped. */
export function parseRegistry(json: string): Map<string, RegistryEntry> {
  const map = new Map<string, RegistryEntry>();
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return map;
  }
  const list = Array.isArray(data) ? data : Array.isArray((data as { conductors?: unknown })?.conductors) ? (data as { conductors: unknown[] }).conductors : [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const slug = typeof r.slug === "string" ? r.slug.trim() : "";
    if (!slug) continue;
    map.set(slug, {
      slug,
      name: typeof r.name === "string" && r.name.trim() ? r.name.trim() : slug,
      path: typeof r.path === "string" ? r.path : null,
      repo: typeof r.repo === "string" ? r.repo : null,
      extraPaths: Array.isArray(r.extra_repos)
        ? r.extra_repos.flatMap((x) => (x && typeof x === "object" && typeof (x as { path?: unknown }).path === "string" ? [(x as { path: string }).path] : []))
        : [],
    });
  }
  return map;
}

export interface RunRow {
  conductor: string; // the conductor slug (folder name)
  slug: string; // the worker slug (first column)
  branch: string;
  tmux: string | null;
  status: string; // free text, shown as written
  result: string;
  updated: string;
}

const EMPTY_TMUX = new Set(["", "-", "none", "n/a", "na", "null"]);

function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  // Cells may contain escaped pipes (\|).
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

/**
 * Parses a runs.md file: one or more markdown tables. Column names come from
 * each table's header row, case-insensitive. A missing trailing pipe is fine.
 */
export function parseRunsMd(text: string, conductor: string): RunRow[] {
  const rows: RunRow[] = [];
  let header: string[] | null = null;
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("|")) {
      header = null; // a non-table line ends the current table
      continue;
    }
    const cells = splitRow(t);
    if (cells.every((c) => /^:?-{2,}:?$/.test(c) || c === "")) continue; // separator row
    const lower = cells.map((c) => c.toLowerCase());
    if (!header && lower.includes("tmux") && lower.includes("status")) {
      header = lower;
      continue;
    }
    if (!header) continue;
    const get = (name: string) => {
      const i = header!.indexOf(name);
      return i >= 0 && i < cells.length ? cells[i] : "";
    };
    const tmuxRaw = get("tmux");
    rows.push({
      conductor,
      slug: get("slug"),
      branch: get("branch"),
      tmux: EMPTY_TMUX.has(tmuxRaw.toLowerCase()) ? null : tmuxRaw,
      status: get("status"),
      result: get("result"),
      updated: get("updated"),
    });
  }
  return rows;
}

/** Map from tmux session name to its newest runs.md row (later rows win). */
export function indexRowsBySession(rows: readonly RunRow[]): Map<string, RunRow> {
  const map = new Map<string, RunRow>();
  for (const r of rows) if (r.tmux) map.set(r.tmux, r);
  return map;
}

export interface Grouping {
  conductor: string | null; // null means the "Other" group
  via: "runs.md" | "prefix" | "none";
  row: RunRow | null;
}

/**
 * Grouping rule from the spec: first an exact match on the runs.md tmux
 * column, then the longest conductor slug that is a prefix of the session
 * name (followed by "-" or the end), else "Other". Never split on the first hyphen.
 */
export function groupSession(sessionName: string, bySession: Map<string, RunRow>, slugs: Iterable<string>): Grouping {
  const row = bySession.get(sessionName);
  if (row) return { conductor: row.conductor, via: "runs.md", row };
  let best: string | null = null;
  for (const slug of slugs) {
    if (!slug) continue;
    if (sessionName === slug || sessionName.startsWith(`${slug}-`)) {
      if (!best || slug.length > best.length) best = slug;
    }
  }
  if (best) return { conductor: best, via: "prefix", row: null };
  return { conductor: null, via: "none", row: null };
}

// ---------------------------------------------------------------------------
// File loading with mtime caches, so unchanged files are not read again.

export class ConductorStore {
  private runsCache = new Map<string, { mtimeMs: number; size: number; rows: RunRow[] }>();
  private registryCache: { mtimeMs: number; map: Map<string, RegistryEntry> } | null = null;
  private lastScan = 0;
  private slugs: string[] = [];
  private rows: RunRow[] = [];
  /** Goes up when any runs.md file changes; caches key on it. */
  version = 0;

  constructor(
    private readonly conductorDir: string,
    private readonly registryPath: string,
    private readonly minScanMs = 5000,
  ) {}

  registry(): Map<string, RegistryEntry> {
    try {
      const st = statSync(this.registryPath);
      if (!this.registryCache || this.registryCache.mtimeMs !== st.mtimeMs) {
        this.registryCache = { mtimeMs: st.mtimeMs, map: parseRegistry(readFileSync(this.registryPath, "utf8")) };
      }
    } catch {
      this.registryCache = { mtimeMs: -1, map: new Map() };
    }
    return this.registryCache.map;
  }

  /** Re-reads changed runs.md files at most once per minScanMs (force: now). */
  refresh(now = Date.now(), force = false): void {
    if (!force && now - this.lastScan < this.minScanMs) return;
    this.lastScan = now;
    let dirs: string[] = [];
    try {
      dirs = readdirSync(this.conductorDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith("."))
        .map((d) => d.name);
    } catch {
      dirs = [];
    }
    const rows: RunRow[] = [];
    const seen = new Set<string>();
    for (const slug of dirs) {
      const file = join(this.conductorDir, slug, "runs.md");
      try {
        const st = statSync(file);
        let cached = this.runsCache.get(file);
        if (!cached || cached.mtimeMs !== st.mtimeMs || cached.size !== st.size) {
          cached = { mtimeMs: st.mtimeMs, size: st.size, rows: parseRunsMd(readFileSync(file, "utf8"), slug) };
          this.runsCache.set(file, cached);
          this.version++;
        }
        rows.push(...cached.rows);
        seen.add(file);
      } catch {
        // No runs.md for this folder. It still counts as a conductor slug.
      }
    }
    for (const k of this.runsCache.keys()) {
      if (!seen.has(k)) {
        this.runsCache.delete(k);
        this.version++;
      }
    }
    this.slugs = dirs;
    this.rows = rows;
  }

  allSlugs(): string[] {
    return [...new Set([...this.slugs, ...this.registry().keys()])];
  }

  allRows(): RunRow[] {
    return this.rows;
  }
}
