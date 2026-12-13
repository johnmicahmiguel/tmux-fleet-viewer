import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentsLayer, HookReader, combineStatus, hookApplies, joinAgentsToPanes, parseAgents, parseHookFile, parsePs } from "../src/layers.ts";
import { finishedRule, rowMarkedFinished } from "../src/finished.ts";
import type { RunRow } from "../src/conductors.ts";
import type { StatusResult } from "../src/status.ts";
import type { PaneInfo } from "../src/tmux.ts";

const pane = (over: Partial<PaneInfo> = {}): PaneInfo => ({
  sessionName: "s", sessionId: "$1", windowIndex: 0, paneIndex: 0, paneId: "%1", panePid: 100, command: "2.1.339", activity: 1,
  width: 80, height: 24, alternate: false, dead: false, inMode: false, attached: false, sessionCreated: 1, serverPid: 555, cwd: null, ...over,
});
const screen = (status: StatusResult["status"], kind: StatusResult["kind"] = "claude"): StatusResult => ({ status, kind, reason: "screen" });
const hook = (status: "working" | "waiting" | "idle", at = 1000) => ({ pane: "%1", serverPid: 555, status, event: "E", at });

describe("hook files", () => {
  test("parse", () => {
    expect(parseHookFile('{"v":1,"pane":"%3","server_pid":9,"event":"Stop","status":"idle","at":5}')).toEqual({ pane: "%3", serverPid: 9, event: "Stop", status: "idle", at: 5 });
    expect(parseHookFile('{"pane":"x","status":"idle","at":5}')).toBeNull();
    expect(parseHookFile('{"pane":"%3","status":"busy","at":5}')).toBeNull();
    expect(parseHookFile("not json")).toBeNull();
  });
  test("reader reads only pane files", () => {
    const dir = mkdtempSync(join(tmpdir(), "fv-hooks-"));
    writeFileSync(join(dir, "pane-3.json"), '{"pane":"%3","status":"waiting","at":5,"event":"Notification"}');
    writeFileSync(join(dir, "pane-4.json.123.tmp"), "{}");
    writeFileSync(join(dir, "other.json"), '{"pane":"%9","status":"idle","at":5}');
    const r = new HookReader(dir).read();
    expect([...r.keys()]).toEqual(["%3"]);
    expect(new HookReader("/nonexistent/fv").read().size).toBe(0);
  });
  test("applies only to the same tmux server and while fresh", () => {
    expect(hookApplies(hook("idle", 1000), pane(), 1000 + 60)).toBe(true);
    expect(hookApplies({ ...hook("idle"), serverPid: 1 }, pane(), 1060)).toBe(false);
    expect(hookApplies(hook("idle", 1000), pane(), 1000 + 13 * 3600)).toBe(false);
    expect(hookApplies(undefined, pane(), 1)).toBe(false);
  });
});

describe("claude agents --json", () => {
  const json = JSON.stringify([
    { pid: 100, status: "busy", sessionId: "a", name: "x", cwd: "/", kind: "interactive" },
    { pid: 201, status: "idle", sessionId: "b", name: "y" },
    { pid: 999, status: "idle", sessionId: "c", name: "z" },
    { nope: 1 },
  ]);
  test("parse and join by pane pid or parent pid", () => {
    const agents = parseAgents(json);
    expect(agents).toHaveLength(3);
    const parent = parsePs("  201   200\n  200     1\n 999 1\nbad\n");
    const joined = joinAgentsToPanes(agents, new Map([[100, "%1"], [200, "%2"]]), parent);
    expect(joined.get("%1")?.status).toBe("busy");
    expect(joined.get("%2")?.sessionId).toBe("b");
    expect(joined.size).toBe(2);
    expect(parseAgents("garbage")).toEqual([]);
  });
  test("layer refreshes at most once per interval and only runs ps when needed", async () => {
    let agentsCalls = 0;
    let psCalls = 0;
    const layer = new AgentsLayer(
      "/bin/claude",
      1000,
      async () => (agentsCalls++, { ok: true, code: 0, stdout: json, stderr: "", timedOut: false }),
      async () => (psCalls++, { ok: true, code: 0, stdout: "201 200\n", stderr: "", timedOut: false }),
    );
    layer.maybeRefresh([pane({ panePid: 100 }), pane({ paneId: "%2", panePid: 200 })], 5000);
    layer.maybeRefresh([pane()], 5500);
    await Bun.sleep(10);
    expect(agentsCalls).toBe(1);
    expect(psCalls).toBe(1);
    expect(layer.current().get("%2")?.status).toBe("idle");
    const off = new AgentsLayer(null);
    off.maybeRefresh([pane()], 0);
    expect(off.current().size).toBe(0);
  });
});

describe("combineStatus", () => {
  const busy = { pid: 1, status: "busy", sessionId: "", name: "" };
  const idle = { pid: 1, status: "idle", sessionId: "", name: "" };
  test("non-Claude panes use the screen only", () => {
    expect(combineStatus(screen("idle", "shell"), hook("working"), busy)).toMatchObject({ status: "idle", source: "screen" });
  });
  test("hook first", () => {
    expect(combineStatus(screen("idle"), hook("working"), undefined)).toMatchObject({ status: "working", source: "hook" });
    expect(combineStatus(screen("idle"), hook("waiting"), idle)).toMatchObject({ status: "waiting", source: "hook" });
  });
  test("a dialog on screen beats a hook that lags", () => {
    expect(combineStatus(screen("waiting"), hook("working"), busy)).toMatchObject({ status: "waiting", source: "screen" });
  });
  test("hook and agents disagree: unknown, not idle", () => {
    expect(combineStatus(screen("idle"), hook("idle"), busy)).toMatchObject({ status: "unknown" });
    expect(combineStatus(screen("idle"), hook("working"), idle)).toMatchObject({ status: "unknown" });
  });
  test("no hook: screen, then agents", () => {
    expect(combineStatus(screen("working"), null, idle)).toMatchObject({ status: "working", source: "screen" });
    expect(combineStatus(screen("unknown"), null, busy)).toMatchObject({ status: "working", source: "agents" });
    expect(combineStatus(screen("unknown"), null, undefined)).toMatchObject({ status: "unknown", source: "none" });
  });
});

describe("finished rule", () => {
  const row = (status: string): RunRow => ({ conductor: "c", slug: "s", branch: "b", tmux: "c-s", status, result: "", updated: "" });
  test("rule (a) uses the first word of the status", () => {
    for (const s of ["done", "Done", "merged", "cleaned", "done, pushed 3 commits", "merged into dev"]) expect(rowMarkedFinished(row(s))).toBe(true);
    for (const s of ["running", "parked, shipcheck done (read-only)", "released", "idle", "", "undone"]) expect(rowMarkedFinished(row(s))).toBe(false);
    expect(rowMarkedFinished(null)).toBe(false);
  });
  test("rule (b) needs a merged answer", () => {
    expect(finishedRule(row("running"), { merged: true, target: "main", reason: "b merged into main" })).toMatchObject({ finished: true, rule: "git" });
    expect(finishedRule(row("running"), { merged: false, target: "main", reason: "x" }).finished).toBe(false);
    expect(finishedRule(row("running"), null)).toMatchObject({ finished: false, detail: "git check pending" });
    expect(finishedRule(null, { merged: true, target: "main", reason: "" }).finished).toBe(false);
  });
});
