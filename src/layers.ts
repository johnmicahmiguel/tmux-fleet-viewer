// Status layers, in order of trust:
// 1. hook status files (opt-in hook, see docs/hook.md),
// 2. the screen check (src/status.ts),
// 3. claude agents --json (busy or idle per Claude process).
// Missing, stale or foreign sources are skipped. When two sources that both
// apply disagree on working versus idle, the answer is "unknown".

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { execClaudeAgents, execPs, type ExecResult } from "./exec.ts";
import type { Status, StatusResult } from "./status.ts";
import type { PaneInfo } from "./tmux.ts";

export interface HookStatus {
  pane: string;
  serverPid: number;
  status: "working" | "waiting" | "idle";
  event: string;
  at: number; // unix seconds
}

export const HOOK_MAX_AGE_S = 12 * 3600;

export function parseHookFile(text: string): HookStatus | null {
  let d: Record<string, unknown>;
  try {
    d = JSON.parse(text);
  } catch {
    return null;
  }
  if (!d || typeof d !== "object") return null;
  const pane = typeof d.pane === "string" && /^%\d+$/.test(d.pane) ? d.pane : null;
  const status = d.status === "working" || d.status === "waiting" || d.status === "idle" ? d.status : null;
  const at = typeof d.at === "number" ? d.at : null;
  if (!pane || !status || at === null) return null;
  return { pane, status, at, serverPid: typeof d.server_pid === "number" ? d.server_pid : 0, event: typeof d.event === "string" ? d.event : "" };
}

/** Reads hook files from the status folder. Unchanged files are not read again. */
export class HookReader {
  private cache = new Map<string, { mtimeMs: number; value: HookStatus | null }>();
  constructor(private readonly dir: string) {}

  read(): Map<string, HookStatus> {
    const out = new Map<string, HookStatus>();
    let names: string[] = [];
    try {
      names = readdirSync(this.dir).filter((n) => /^pane-\d+\.json$/.test(n));
    } catch {
      this.cache.clear();
      return out;
    }
    const seen = new Set<string>();
    for (const n of names) {
      const f = join(this.dir, n);
      seen.add(f);
      try {
        const st = statSync(f);
        if (st.size > 4096) continue;
        let c = this.cache.get(f);
        if (!c || c.mtimeMs !== st.mtimeMs) {
          c = { mtimeMs: st.mtimeMs, value: parseHookFile(readFileSync(f, "utf8")) };
          this.cache.set(f, c);
        }
        if (c.value) out.set(c.value.pane, c.value);
      } catch {
        // file left between readdir and stat
      }
    }
    for (const k of this.cache.keys()) if (!seen.has(k)) this.cache.delete(k);
    return out;
  }
}

/** A hook file applies only to a live Claude pane on the same tmux server, and only while fresh. */
export function hookApplies(h: HookStatus | undefined, pane: PaneInfo, nowS: number): h is HookStatus {
  if (!h) return false;
  if (h.serverPid && pane.serverPid && h.serverPid !== pane.serverPid) return false;
  if (nowS - h.at > HOOK_MAX_AGE_S) return false;
  return true;
}

// ---------------------------------------------------------------------------
// claude agents --json

export interface AgentInfo {
  pid: number;
  status: "busy" | "idle" | string;
  sessionId: string;
  name: string;
}

export function parseAgents(json: string): AgentInfo[] {
  let d: unknown;
  try {
    d = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(d)) return [];
  const out: AgentInfo[] = [];
  for (const a of d) {
    if (!a || typeof a !== "object") continue;
    const r = a as Record<string, unknown>;
    if (typeof r.pid !== "number") continue;
    out.push({ pid: r.pid, status: String(r.status ?? ""), sessionId: String(r.sessionId ?? ""), name: String(r.name ?? "") });
  }
  return out;
}

export function parsePs(text: string): Map<number, number> {
  const parent = new Map<number, number>();
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (m) parent.set(Number(m[1]), Number(m[2]));
  }
  return parent;
}

/**
 * Joins agents to panes: the Claude pid is the pane pid, or a child or
 * grandchild of it (Claude started from the pane's shell).
 */
export function joinAgentsToPanes(agents: AgentInfo[], panePids: Map<number, string>, parent: Map<number, number>): Map<string, AgentInfo> {
  const out = new Map<string, AgentInfo>();
  for (const a of agents) {
    let pid: number | undefined = a.pid;
    for (let depth = 0; depth < 3 && pid; depth++) {
      const pane = panePids.get(pid);
      if (pane) {
        out.set(pane, a);
        break;
      }
      pid = parent.get(pid);
    }
  }
  return out;
}

export type ExecFn = () => Promise<ExecResult>;

/**
 * Polls claude agents --json at a slow interval while the grid is active.
 * Starting the Claude CLI costs far more than a tmux call, so this layer runs
 * at most every intervalMs and never blocks a tick.
 */
export class AgentsLayer {
  private byPane = new Map<string, AgentInfo>();
  private lastRun = 0;
  private running = false;
  enabled = true;

  constructor(
    private readonly claudeBin: string | null,
    private readonly intervalMs = 30_000,
    private readonly runAgents: ExecFn = () => execClaudeAgents(claudeBin ?? "claude"),
    private readonly runPs: ExecFn = () => execPs(),
  ) {
    if (!claudeBin) this.enabled = false;
  }

  current(): Map<string, AgentInfo> {
    return this.byPane;
  }

  /** Starts a refresh in the background when due. */
  maybeRefresh(panes: PaneInfo[], now = Date.now()): void {
    if (!this.enabled || this.running || now - this.lastRun < this.intervalMs) return;
    this.running = true;
    this.lastRun = now;
    this.refresh(panes).finally(() => {
      this.running = false;
    });
  }

  async refresh(panes: PaneInfo[]): Promise<void> {
    try {
      const r = await this.runAgents();
      if (!r.ok) {
        this.byPane = new Map();
        return;
      }
      const agents = parseAgents(r.stdout);
      const panePids = new Map(panes.map((p) => [p.panePid, p.paneId] as [number, string]));
      let parent = new Map<number, number>();
      if (agents.some((a) => !panePids.has(a.pid))) {
        const ps = await this.runPs();
        if (ps.ok) parent = parsePs(ps.stdout);
      }
      this.byPane = joinAgentsToPanes(agents, panePids, parent);
    } catch {
      this.byPane = new Map();
    }
  }
}

// ---------------------------------------------------------------------------

export interface LayeredStatus extends StatusResult {
  source: "hook" | "screen" | "agents" | "none";
}

function agentStatus(a: AgentInfo | undefined): Status | null {
  if (!a) return null;
  if (a.status === "busy") return "working";
  if (a.status === "idle") return "idle";
  return null;
}

/** Combines the layers for one pane. */
export function combineStatus(screen: StatusResult, hook: HookStatus | null, agent: AgentInfo | undefined): LayeredStatus {
  if (screen.kind !== "claude") return { ...screen, source: screen.status === "unknown" ? "none" : "screen" };
  const fromAgents = agentStatus(agent);
  if (hook) {
    if (hook.status === "waiting") return { ...screen, status: "waiting", reason: `hook ${hook.event}`, source: "hook" };
    // A dialog on screen beats a hook file that has not caught up yet.
    if (screen.status === "waiting") return { ...screen, source: "screen" };
    if (fromAgents && fromAgents !== hook.status) {
      return { ...screen, status: "unknown", reason: `hook says ${hook.status}, agents says ${fromAgents}`, source: "none" };
    }
    return { ...screen, status: hook.status, reason: `hook ${hook.event}`, source: "hook" };
  }
  if (screen.status !== "unknown") return { ...screen, source: "screen" };
  if (fromAgents) return { ...screen, status: fromAgents, reason: `claude agents: ${agent!.status}`, source: "agents" };
  return { ...screen, source: "none" };
}
