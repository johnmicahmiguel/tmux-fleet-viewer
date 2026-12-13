import { describe, expect, test } from "bun:test";
import { Hub, diffSnapshots } from "../src/hub.ts";
import type { Snapshot, Tile } from "../src/collector.ts";

const tile = (id: string, html = "x"): Tile =>
  ({
    session: `s${id}`,
    sessionId: "$" + id,
    sessionCreated: 1,
    paneId: "%" + id,
    panes: 1,
    command: "zsh",
    kind: "shell",
    status: "idle",
    reason: "",
    activity: 1,
    width: 80,
    height: 24,
    html,
    conductor: null,
    project: null,
    groupedBy: "none",
    run: null,
  }) as unknown as Tile;
const snap = (tiles: Tile[]): Snapshot => ({ at: 1, tmuxRunning: true, error: null, groups: [{ conductor: null, project: null, tiles }], sessionCount: tiles.length });

describe("diffSnapshots", () => {
  test("first diff is full", () => {
    const { diff } = diffSnapshots(null, snap([tile("1"), tile("2")]));
    expect(diff.full).toBe(true);
    expect(diff.upsert).toHaveLength(2);
  });
  test("only changed and removed tiles", () => {
    const a = diffSnapshots(null, snap([tile("1"), tile("2"), tile("3")]));
    const { diff } = diffSnapshots(a.index, snap([tile("1"), tile("2", "changed")]));
    expect(diff.full).toBe(false);
    expect(diff.upsert.map((t) => t.sessionId)).toEqual(["$2"]);
    expect(diff.remove).toEqual(["$3@1"]);
  });
  test("a reused session id with a new creation time is a new tile", () => {
    const a = diffSnapshots(null, snap([tile("1")]));
    const t = { ...tile("1"), sessionCreated: 2 };
    const { diff } = diffSnapshots(a.index, snap([t]));
    expect(diff.remove).toEqual(["$1@1"]);
    expect(diff.upsert).toHaveLength(1);
  });
});

describe("Hub", () => {
  test("polls only while a client is connected", async () => {
    let calls = 0;
    const hub = new Hub(
      {
        snapshot: async () => {
          calls++;
          return snap([tile("1")]);
        },
      },
      20,
    );
    await Bun.sleep(80);
    expect(calls).toBe(0); // no browser, no tmux
    const ac = new AbortController();
    const res = hub.connect(ac.signal, {});
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain("retry:");
    await Bun.sleep(120);
    expect(calls).toBeGreaterThan(2);
    expect(hub.clientCount).toBe(1);
    ac.abort();
    await Bun.sleep(10);
    expect(hub.clientCount).toBe(0);
    const after = calls;
    await Bun.sleep(100);
    expect(calls).toBe(after); // stopped
    reader.releaseLock();
  });
});

describe("Hub with two clients", () => {
  test("a late client starts from the snapshot the diffs are based on", async () => {
    let n = 0;
    const snaps = [snap([tile("1")]), snap([tile("1"), tile("2")]), snap([tile("1")]), snap([tile("1")])];
    const hub = new Hub({ snapshot: async () => snaps[Math.min(n++, snaps.length - 1)] }, 15);
    const a = new AbortController();
    hub.connect(a.signal, {});
    await Bun.sleep(25); // first tick done: hub holds snaps[1]
    const b = new AbortController();
    const res = hub.connect(b.signal, {});
    const reader = res.body!.getReader();
    let text = "";
    const deadline = Date.now() + 200;
    while (Date.now() < deadline && !text.includes('"remove":["$2@1"]')) {
      const r = await Promise.race([reader.read(), Bun.sleep(50).then(() => null)]);
      if (r && r.value) text += new TextDecoder().decode(r.value);
    }
    // The late client got a full list with tile 2, then a diff that removes it.
    expect(text).toContain('"full":true');
    expect(text).toContain('"remove":["$2@1"]');
    a.abort();
    b.abort();
    reader.releaseLock();
  });
});
