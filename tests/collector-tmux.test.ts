// End-to-end read-only test with real tmux. It runs on its own tmux server
// (tmux -L <random socket>), so it never sees or touches the live sessions on
// the default server. Every session it makes is named fleet-viewer-test-*.
// It checks that the collector finds the sessions, marks the finished ones,
// and leaves every session and pane exactly as it was.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Collector } from "../src/collector.ts";
import { ConductorStore } from "../src/conductors.ts";
import { MergeCache } from "../src/git.ts";
import { resolveTmuxBin } from "../src/tmux.ts";

const TMUX = resolveTmuxBin();
const SOCKET = `fleet-viewer-test-${process.pid}-${Date.now()}`;
const hasTmux = existsSync(TMUX);
const names = {
  idle: "fleet-viewer-test-idle",
  dev: "fleet-viewer-test-dev",
  wait: "fleet-viewer-test-wait",
  open: "fleet-viewer-test-open",
};

function t(...args: string[]) {
  const r = Bun.spawnSync([TMUX, "-L", SOCKET, ...args], { env: { ...process.env, TMUX: "", LANG: "en_US.UTF-8" } });
  return { ok: r.exitCode === 0, out: r.stdout.toString() };
}

let dir = "";
let socketPath = "";
let prevSocket: string | undefined;

beforeAll(async () => {
  if (!hasTmux) return;
  prevSocket = process.env.FLEET_TMUX_SOCKET;
  process.env.FLEET_TMUX_SOCKET = SOCKET;
  dir = mkdtempSync(join(tmpdir(), "fv-tmux-"));
  mkdirSync(join(dir, "conductors", "fleet-viewer-test"), { recursive: true });
  writeFileSync(join(dir, "fleet.json"), "[]");
  writeFileSync(
    join(dir, "conductors", "fleet-viewer-test", "runs.md"),
    [
      "| slug | branch | session_id | tmux | status | result | updated |",
      "|---|---|---|---|---|---|---|",
      `| a | - | x | ${names.idle} | done | r | t |`,
      `| b | - | x | ${names.dev} | done | r | t |`,
      `| c | - | x | ${names.wait} | merged | r | t |`,
      `| d | - | x | ${names.open} | running | r | t |`,
    ].join("\n"),
  );
  // An idle shell, a long-running process (like a dev server), a y/n prompt, and an open run.
  t("new-session", "-d", "-s", names.idle, "-x", "80", "-y", "24", "/bin/sh");
  t("new-session", "-d", "-s", names.dev, "-x", "80", "-y", "24", "sleep 600");
  t("new-session", "-d", "-s", names.wait, "-x", "80", "-y", "24", "/bin/sh -c 'printf \"Overwrite? (y/n) \"; read x'");
  t("new-session", "-d", "-s", names.open, "-x", "80", "-y", "24", "/bin/sh");
  socketPath = t("display-message", "-p", "#{socket_path}").out.trim();
  await Bun.sleep(400);
});

afterAll(() => {
  if (!hasTmux) return;
  // Close only the sessions this test made, on its own socket.
  for (const n of Object.values(names)) t("kill-session", "-t", `=${n}`);
  // The test server exits with its last session; remove its socket file.
  if (socketPath.includes("fleet-viewer-test-") && existsSync(socketPath)) unlinkSync(socketPath);
  if (prevSocket === undefined) delete process.env.FLEET_TMUX_SOCKET;
  else process.env.FLEET_TMUX_SOCKET = prevSocket;
});

const sessionsNow = () => t("list-sessions", "-F", "#{session_name} #{session_id} #{session_created}").out.trim().split("\n").sort();
const panesNow = () => t("list-panes", "-a", "-F", "#{pane_id} #{pane_pid} #{pane_dead}").out.trim().split("\n").sort();

describe.skipIf(!hasTmux)("collector with real tmux (isolated socket)", () => {
  test("shows every session, marks the finished ones, and changes nothing", async () => {
    const before = { sessions: sessionsNow(), panes: panesNow() };
    const store = new ConductorStore(join(dir, "conductors"), join(dir, "fleet.json"), 0);
    const collector = new Collector({ store, cacheMs: 0, merges: new MergeCache(), shellQuietS: 0 });
    const snap = await collector.snapshot(Date.now());
    const tiles = new Map(snap.groups.flatMap((g) => g.tiles).map((x) => [x.session, x]));
    expect([...tiles.keys()].sort()).toEqual(Object.values(names).sort());
    expect(tiles.get(names.idle)!.finished).toMatchObject({ rule: "runs.md" });
    expect(tiles.get(names.dev)!.finished).toMatchObject({ rule: "runs.md" });
    expect(tiles.get(names.wait)!.finished).toMatchObject({ rule: "runs.md" });
    expect(tiles.get(names.open)!.finished).toBeNull();
    expect(tiles.get(names.wait)!.status).toBe("waiting");
    // The detail view reads history, and nothing else.
    expect(await collector.detail(tiles.get(names.wait)!.paneId, 100)).not.toBeNull();
    await collector.snapshot(Date.now() + 5000);
    expect({ sessions: sessionsNow(), panes: panesNow() }).toEqual(before);
  });
});
