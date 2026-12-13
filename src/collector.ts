// Builds fleet snapshots on demand. The SSE hub (src/hub.ts) calls it on a
// timer only while a browser is connected, and answers are cached for a short
// time, so an idle server (no page open) runs no tmux at all.

import { ansiToHtml, sanitizeForTerminal } from "./ansi.ts";
import { classify, type PaneKind, type Status } from "./status.ts";
import { ConductorStore, groupSession, indexRowsBySession, type RunRow } from "./conductors.ts";
import { finishedRule, rowMarkedFinished, type FinishedRule } from "./finished.ts";
import { MergeCache } from "./git.ts";
import type { LiveClaude } from "./usage.ts";
import { AgentsLayer, HookReader, combineStatus, hookApplies, type HookStatus, type LayeredStatus } from "./layers.ts";
import {
  captureBatchCommands,
  isNoServer,
  listPanesCommand,
  parseListPanes,
  runTmux,
  splitCaptureOutput,
  type PaneInfo,
  type TmuxRunner,
} from "./tmux.ts";

/** Why a session counts as finished. The Finished tab only shows it. */
export interface FinishedInfo {
  rule: FinishedRule;
  detail: string;
}

export interface Tile {
  session: string;
  sessionId: string;
  sessionCreated: number;
  paneId: string;
  panes: number; // panes in this session; the tile shows the first one
  command: string;
  kind: PaneKind;
  status: Status;
  reason: string;
  source: LayeredStatus["source"];
  activity: number; // unix seconds of the last change tmux saw
  capturedAt: number; // ms, when the preview was captured
  waitingSince: number | null; // ms, when the status turned "waiting"
  width: number;
  height: number;
  html: string; // colored, escaped preview
  conductor: string | null;
  project: string | null;
  groupedBy: "runs.md" | "prefix" | "none";
  run: Pick<RunRow, "slug" | "branch" | "status" | "result" | "updated"> | null;
  finished: FinishedInfo | null;
}

export interface Group {
  conductor: string | null;
  project: string | null;
  tiles: Tile[];
}

export interface Snapshot {
  at: number; // ms
  tmuxRunning: boolean;
  error: string | null;
  groups: Group[];
  sessionCount: number;
}

interface CaptureEntry {
  activity: number;
  capturedAt: number;
  text: string;
}

// Tile previews use the visible screen. The page shows the last lines only.
const PREVIEW_LINES = 30;
// Capture again when nothing changed but this much time passed (spinner text can
// change without a window activity update).
const MAX_CAPTURE_AGE_MS = 10_000;
const STATUS_ORDER: Record<Status, number> = { waiting: 0, working: 1, unknown: 2, idle: 3 };

export function trimPreview(text: string, lines = PREVIEW_LINES): string {
  const all = text.split("\n");
  let end = all.length;
  while (end > 0 && all[end - 1].replace(/\u001b\[[0-9;:]*m/g, "").trim() === "") end--;
  return all.slice(Math.max(0, end - lines), end).join("\n");
}

export const sessionKey = (sessionId: string, created: number) => `${sessionId}@${created}`;

export interface CollectorOptions {
  tmux?: TmuxRunner;
  store: ConductorStore;
  cacheMs?: number;
  merges?: MergeCache;
  hooks?: HookReader | null;
  agents?: AgentsLayer | null;
  /**
   * A shell pane counts as idle only after this many seconds with no output.
   * The pane command stays "bash" while a script loop runs in it, so the
   * prompt alone cannot tell "waiting at a prompt" from "running a script".
   */
  shellQuietS?: number;
}

export class Collector {
  readonly tmux: TmuxRunner;
  readonly store: ConductorStore;
  readonly merges: MergeCache;
  readonly hooks: HookReader | null;
  readonly agents: AgentsLayer | null;
  private readonly cacheMs: number;
  private readonly shellQuietS: number;
  private captures = new Map<string, CaptureEntry>();
  private last: Snapshot | null = null;
  private inflight: Promise<Snapshot> | null = null;
  private knownPanes = new Map<string, PaneInfo>();
  private waitingSince = new Map<string, number>(); // session key to ms

  constructor(opts: CollectorOptions) {
    this.tmux = opts.tmux ?? runTmux;
    this.store = opts.store;
    this.cacheMs = opts.cacheMs ?? 1500;
    this.merges = opts.merges ?? new MergeCache();
    this.hooks = opts.hooks ?? null;
    this.agents = opts.agents ?? null;
    this.shellQuietS = opts.shellQuietS ?? 15;
  }

  /** Returns a cached snapshot if fresh, else collects one. Concurrent callers share one run. */
  async snapshot(now = Date.now()): Promise<Snapshot> {
    if (this.last && now - this.last.at < this.cacheMs) return this.last;
    if (this.inflight) return this.inflight;
    this.inflight = this.collect(now).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  /** True if the pane id was in the latest pane list. */
  hasPane(paneId: string): boolean {
    return this.knownPanes.has(paneId);
  }

  async listPanes(): Promise<{ panes: PaneInfo[]; running: boolean; error: string | null }> {
    const res = await this.tmux([listPanesCommand()]);
    if (!res.ok) {
      if (isNoServer(res.stderr)) return { panes: [], running: false, error: null };
      return { panes: [], running: false, error: "tmux list-panes failed" };
    }
    return { panes: parseListPanes(res.stdout), running: true, error: null };
  }

  /** Captures several panes in one tmux call. One missing pane stops the batch, so retry once with a fresh list. */
  async captureMany(ids: string[], startLine?: number): Promise<{ texts: Map<string, string>; panes?: PaneInfo[] }> {
    if (ids.length === 0) return { texts: new Map() };
    const res = await this.tmux(captureBatchCommands(ids, startLine));
    const texts = splitCaptureOutput(res.stdout);
    if (res.ok) return { texts };
    const fresh = await this.listPanes();
    const alive = new Set(fresh.panes.map((p) => p.paneId));
    const retryIds = ids.filter((id) => alive.has(id) && !texts.has(id));
    if (retryIds.length > 0) {
      const res2 = await this.tmux(captureBatchCommands(retryIds, startLine));
      for (const [k, v] of splitCaptureOutput(res2.stdout)) texts.set(k, v);
    }
    return { texts, panes: fresh.panes };
  }

  /** Status of one pane from all layers. hooks: the current hook files. */
  paneStatus(p: PaneInfo, screen: string | undefined, hooks: Map<string, HookStatus>, nowS: number): LayeredStatus {
    let base = classify(p.command, screen, p.dead);
    if (this.shellQuietS > 0 && base.kind === "shell" && base.status === "idle" && nowS - p.activity < this.shellQuietS) {
      base = { ...base, status: "working", reason: "recent output in a shell" };
    }
    const h = hooks.get(p.paneId);
    const hook = base.kind === "claude" && hookApplies(h, p, nowS) ? h : null;
    return combineStatus(base, hook, this.agents?.current().get(p.paneId));
  }

  private async collect(now: number): Promise<Snapshot> {
    this.store.refresh(now);
    const listed = await this.listPanes();
    let panes = listed.panes;
    if (!listed.running) {
      this.captures.clear();
      this.knownPanes.clear();
      this.waitingSince.clear();
      this.last = { at: now, tmuxRunning: false, error: listed.error, groups: [], sessionCount: 0 };
      return this.last;
    }

    // One tile per session, showing the first pane by window and pane index.
    const bySession = new Map<string, PaneInfo[]>();
    for (const p of panes) {
      const list = bySession.get(p.sessionId) ?? [];
      list.push(p);
      bySession.set(p.sessionId, list);
    }
    const primary: PaneInfo[] = [];
    for (const list of bySession.values()) {
      list.sort((a, b) => a.windowIndex - b.windowIndex || a.paneIndex - b.paneIndex);
      primary.push(list[0]);
    }

    // Capture only panes that changed or whose capture is old.
    const need = primary
      .filter((p) => {
        const c = this.captures.get(p.paneId);
        return !c || c.activity !== p.activity || now - c.capturedAt > MAX_CAPTURE_AGE_MS;
      })
      .map((p) => p.paneId);
    const { texts, panes: fresh } = await this.captureMany(need);
    if (fresh) {
      const alive = new Set(fresh.map((p) => p.paneId));
      panes = panes.filter((p) => alive.has(p.paneId));
    }
    for (const p of primary) {
      const t = texts.get(p.paneId);
      if (t !== undefined) this.captures.set(p.paneId, { activity: p.activity, capturedAt: now, text: t });
    }
    const alivePanes = new Set(panes.map((p) => p.paneId));
    for (const id of this.captures.keys()) if (!alivePanes.has(id)) this.captures.delete(id);
    this.knownPanes = new Map(panes.map((p) => [p.paneId, p]));
    this.agents?.maybeRefresh(panes, now);

    const hooks = this.hooks?.read() ?? new Map<string, HookStatus>();
    const nowS = Math.floor(now / 1000);
    const rows = indexRowsBySession(this.store.allRows());
    const slugs = this.store.allSlugs();
    const registry = this.store.registry();
    const groups = new Map<string | null, Group>();
    const liveKeys = new Set<string>();

    for (const p of primary) {
      if (!alivePanes.has(p.paneId)) continue;
      const key = sessionKey(p.sessionId, p.sessionCreated);
      liveKeys.add(key);
      const cap = this.captures.get(p.paneId);
      const st = this.paneStatus(p, cap?.text, hooks, nowS);
      const g = groupSession(p.sessionName, rows, slugs);
      const project = g.conductor ? (registry.get(g.conductor)?.name ?? null) : null;

      if (st.status === "waiting") {
        if (!this.waitingSince.has(key)) this.waitingSince.set(key, now);
      } else {
        this.waitingSince.delete(key);
      }

      // Finished: only with an exact runs.md row (rule (b) needs its branch).
      let finished: FinishedInfo | null = null;
      if (g.row) {
        const repo = registry.get(g.row.conductor)?.path ?? null;
        // Rule (a) needs no git, so only ask git when the row is not marked.
        const merge = rowMarkedFinished(g.row) ? null : this.merges.peek(repo, g.row.branch, this.store.version, now);
        const ans = finishedRule(g.row, merge);
        if (ans.finished && ans.rule) finished = { rule: ans.rule, detail: ans.detail };
      }

      const tile: Tile = {
        session: p.sessionName,
        sessionId: p.sessionId,
        sessionCreated: p.sessionCreated,
        paneId: p.paneId,
        panes: bySession.get(p.sessionId)?.length ?? 1,
        command: p.command,
        kind: st.kind,
        status: st.status,
        reason: st.reason,
        source: st.source,
        activity: p.activity,
        capturedAt: cap?.capturedAt ?? 0,
        waitingSince: this.waitingSince.get(key) ?? null,
        width: p.width,
        height: p.height,
        html: cap ? ansiToHtml(trimPreview(cap.text)) : "",
        conductor: g.conductor,
        project,
        groupedBy: g.via,
        run: g.row
          ? { slug: g.row.slug, branch: g.row.branch, status: g.row.status, result: g.row.result, updated: g.row.updated }
          : null,
        finished,
      };
      const group = groups.get(g.conductor) ?? { conductor: g.conductor, project, tiles: [] };
      group.tiles.push(tile);
      groups.set(g.conductor, group);
    }

    // Forget the timers of sessions that closed.
    for (const key of this.waitingSince.keys()) if (!liveKeys.has(key)) this.waitingSince.delete(key);

    const ordered = [...groups.values()];
    for (const g of ordered) {
      g.tiles.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.session.localeCompare(b.session));
    }
    ordered.sort((a, b) => {
      if (a.conductor === null) return 1;
      if (b.conductor === null) return -1;
      return a.conductor.localeCompare(b.conductor);
    });

    this.last = {
      at: now,
      tmuxRunning: true,
      error: null,
      groups: ordered,
      sessionCount: ordered.reduce((n, g) => n + g.tiles.length, 0),
    };
    return this.last;
  }

  /**
   * Live Claude panes from the latest snapshot, for the usage panel: the tmux
   * session, its conductor, the pane folder and the Claude session id from
   * claude agents --json when that layer knows the pane.
   */
  liveClaude(): LiveClaude[] {
    const out: LiveClaude[] = [];
    for (const g of this.last?.groups ?? []) {
      for (const t of g.tiles) {
        if (t.kind !== "claude") continue;
        const agent = this.agents?.current().get(t.paneId);
        out.push({
          session: t.session,
          conductor: t.conductor,
          paneId: t.paneId,
          cwd: this.knownPanes.get(t.paneId)?.cwd ?? null,
          agentSession: agent?.sessionId ? agent.sessionId : null,
        });
      }
    }
    return out;
  }

  /** Longer capture with history for the detail view. Only for a pane in the latest list. */
  async detail(paneId: string, lines = 200): Promise<{ html: string; text: string } | null> {
    if (!/^%\d+$/.test(paneId) || !this.knownPanes.has(paneId)) return null;
    const n = Math.max(10, Math.min(2000, Math.floor(lines)));
    const { texts } = await this.captureMany([paneId], -n);
    const text = texts.get(paneId);
    if (text === undefined) return null;
    const trimmed = trimPreview(text, n + 100);
    return { html: ansiToHtml(trimmed), text: sanitizeForTerminal(trimmed) };
  }
}
