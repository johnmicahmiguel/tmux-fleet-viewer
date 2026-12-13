import { describe, expect, test } from "bun:test";
import { Collector, trimPreview } from "../src/collector.ts";
import { ConductorStore } from "../src/conductors.ts";
import { FIELD_SEP, type TmuxResult } from "../src/tmux.ts";

const M = "\u001eFLEETVIEW-PANE ";
const pane = (session: string, sid: string, id: string, cmd: string, act = 100) =>
  [session, sid, "0", "0", id, "1", cmd, String(act), "80", "24", "0", "0", "0", "0", "1700000000", "555"].join(FIELD_SEP);

function store() {
  const s = new ConductorStore("/nonexistent/fv", "/nonexistent/fleet.json", 0);
  s.allSlugs = () => ["acme", "acme-cf"];
  return s;
}

describe("Collector", () => {
  test("no tmux server is an empty fleet", async () => {
    const c = new Collector({ store: store(), tmux: async () => ({ ok: false, code: 1, stdout: "", stderr: "no server running on /tmp/x" }) });
    const s = await c.snapshot();
    expect(s).toMatchObject({ tmuxRunning: false, error: null, sessionCount: 0 });
  });

  test("groups, classifies and captures only changed panes", async () => {
    const calls: string[][][] = [];
    let act = 100;
    const tmux = async (cmds: readonly (readonly string[])[]): Promise<TmuxResult> => {
      calls.push(cmds.map((c) => [...c]));
      if (cmds[0][0] === "list-panes") {
        return { ok: true, code: 0, stderr: "", stdout: [pane("acme-cf-flags", "$0", "%0", "zsh", act), pane("devserver", "$1", "%1", "node")].join("\n") + "\n" };
      }
      const ids = cmds.filter((c) => c[0] === "capture-pane").map((c) => c[c.indexOf("-t") + 1]);
      return { ok: true, code: 0, stderr: "", stdout: ids.map((id) => `${M}${id}\n${id === "%0" ? "Continue? (y/n)" : "ready"}\n`).join("") };
    };
    const c = new Collector({ store: store(), tmux, cacheMs: 0, shellQuietS: 0 });
    const s1 = await c.snapshot(1);
    expect(s1.groups.map((g) => g.conductor)).toEqual(["acme-cf", null]);
    expect(s1.groups[0].tiles[0]).toMatchObject({ session: "acme-cf-flags", status: "waiting", groupedBy: "prefix" });
    expect(s1.groups[1].tiles[0]).toMatchObject({ session: "devserver", status: "unknown", kind: "process" });
    expect(calls).toHaveLength(2); // one list, one batched capture
    calls.length = 0;
    act = 101;
    await c.snapshot(2);
    const capCmds = calls[1].filter((x) => x[0] === "capture-pane");
    expect(capCmds.map((x) => x[x.indexOf("-t") + 1])).toEqual(["%0"]); // only the changed pane
  });

  test("a pane that closes mid-batch triggers one retry with a fresh list", async () => {
    let lists = 0;
    const tmux = async (cmds: readonly (readonly string[])[]): Promise<TmuxResult> => {
      if (cmds[0][0] === "list-panes") {
        lists++;
        const rows = lists === 1 ? [pane("a", "$0", "%0", "zsh"), pane("b", "$1", "%1", "zsh")] : [pane("b", "$1", "%1", "zsh")];
        return { ok: true, code: 0, stderr: "", stdout: rows.join("\n") };
      }
      const ids = cmds.filter((c) => c[0] === "capture-pane").map((c) => c[c.indexOf("-t") + 1]);
      if (ids[0] === "%0") return { ok: false, code: 1, stderr: "can't find pane: %0", stdout: "" };
      return { ok: true, code: 0, stderr: "", stdout: `${M}%1\n$ \n` };
    };
    const c = new Collector({ store: store(), tmux, cacheMs: 0, shellQuietS: 0 });
    const s = await c.snapshot(1);
    expect(lists).toBe(2);
    expect(s.sessionCount).toBe(1);
    expect(s.groups[0].tiles[0]).toMatchObject({ session: "b", status: "idle" });
  });

  test("detail only for a listed pane", async () => {
    const tmux = async (cmds: readonly (readonly string[])[]): Promise<TmuxResult> => {
      if (cmds[0][0] === "list-panes") return { ok: true, code: 0, stderr: "", stdout: pane("a", "$0", "%0", "zsh") };
      return { ok: true, code: 0, stderr: "", stdout: `${M}%0\n<hi>\n` };
    };
    const c = new Collector({ store: store(), tmux, cacheMs: 0, shellQuietS: 0 });
    await c.snapshot(1);
    expect(await c.detail("%0")).toEqual({ html: "&lt;hi&gt;", text: "<hi>" });
    expect((await c.detail("%0"))!.text).not.toContain("\n");
    expect(await c.detail("%9")).toBeNull();
    expect(await c.detail("x")).toBeNull();
  });

  test("trimPreview drops trailing blank lines and keeps the last n", () => {
    expect(trimPreview("a\nb\nc\n\n\u001b[0m\n", 2)).toBe("b\nc");
  });
});
