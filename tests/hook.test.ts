import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOOK_EVENTS, addHook, removeHook } from "../scripts/install-hook.ts";
import { parseHookFile } from "../src/layers.ts";

const HOOK = join(import.meta.dir, "..", "hooks", "fleet-status-hook.sh");

function runHook(event: object | string, env: Record<string, string>) {
  const r = Bun.spawnSync(["/bin/sh", HOOK], {
    stdin: new TextEncoder().encode(typeof event === "string" ? event : JSON.stringify(event)),
    env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent", ...env },
  });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}

describe("status hook script", () => {
  const dir = mkdtempSync(join(tmpdir(), "fv-hook-"));
  const env = { FLEET_STATE_DIR: dir, TMUX_PANE: "%7", TMUX: "/tmp/tmux-501/default,4242,0" };
  const read = () => parseHookFile(readFileSync(join(dir, "status", "pane-7.json"), "utf8"));
  const cases: [object, string][] = [
    [{ hook_event_name: "SessionStart", session_id: "s1" }, "idle"],
    [{ hook_event_name: "UserPromptSubmit", session_id: "s1" }, "working"],
    [{ hook_event_name: "PreToolUse", tool_name: "Bash" }, "working"],
    [{ hook_event_name: "Notification", notification_type: "permission_prompt" }, "waiting"],
    [{ hook_event_name: "PostToolUse" }, "working"],
    [{ hook_event_name: "Notification", message: "Claude needs your permission to use Bash" }, "waiting"],
    [{ hook_event_name: "PermissionRequest" }, "waiting"],
    [{ hook_event_name: "Stop" }, "idle"],
    [{ hook_event_name: "Notification", notification_type: "idle_prompt" }, "idle"],
  ];
  for (const [ev, status] of cases) {
    test(`${JSON.stringify(ev)} gives ${status}`, () => {
      const r = runHook(ev, env);
      expect(r).toEqual({ code: 0, out: "" });
      expect(read()).toMatchObject({ pane: "%7", serverPid: 4242, status });
    });
  }
  test("SessionEnd removes the file", () => {
    runHook({ hook_event_name: "SessionEnd" }, env);
    expect(existsSync(join(dir, "status", "pane-7.json"))).toBe(false);
  });
  test("outside tmux, bad pane ids, junk input: no file, exit 0, no output", () => {
    const d2 = mkdtempSync(join(tmpdir(), "fv-hook2-"));
    expect(runHook({ hook_event_name: "Stop" }, { FLEET_STATE_DIR: d2 })).toEqual({ code: 0, out: "" });
    expect(runHook({ hook_event_name: "Stop" }, { FLEET_STATE_DIR: d2, TMUX_PANE: "%1/../../x" })).toEqual({ code: 0, out: "" });
    expect(runHook("\u0000garbage{{{", { FLEET_STATE_DIR: d2, TMUX_PANE: "%1" })).toEqual({ code: 0, out: "" });
    expect(existsSync(join(d2, "status")) ? readdirSync(join(d2, "status")) : []).toEqual([]);
  });
  test("an unwritable folder still exits 0", () => {
    expect(runHook({ hook_event_name: "Stop" }, { FLEET_STATE_DIR: "/nonexistent/readonly", TMUX_PANE: "%1" })).toEqual({ code: 0, out: "" });
  });
  test("quotes in values cannot break the JSON", () => {
    runHook('{"hook_event_name":"Stop","session_id":"a\\",\\"status\\":\\"waiting"}', env);
    expect(read()).toMatchObject({ status: "idle" });
  });
});

describe("install-hook (on a scratch settings object, never ~/.claude)", () => {
  const cmd = "/repo/hooks/fleet-status-hook.sh";
  const existing = {
    model: "x",
    hooks: { Stop: [{ hooks: [{ type: "command", command: "/other/hook.sh" }] }], PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/guard.sh" }] }] },
  };
  test("adds next to existing hooks and keeps them", () => {
    const out = addHook(existing, cmd);
    expect(out.model).toBe("x");
    expect(out.hooks!.Stop).toHaveLength(2);
    expect(out.hooks!.Stop[0].hooks[0].command).toBe("/other/hook.sh");
    expect(out.hooks!.PreToolUse[0].matcher).toBe("Bash");
    for (const ev of HOOK_EVENTS) {
      expect(out.hooks![ev].some((m) => m.hooks.some((h) => h.command === cmd && h.async === true))).toBe(true);
    }
    expect(existing.hooks.Stop).toHaveLength(1); // input not changed
  });
  test("is idempotent and removable", () => {
    const twice = addHook(addHook(existing, cmd), cmd);
    expect(twice.hooks!.Stop).toHaveLength(2);
    const back = removeHook(twice, cmd);
    expect(back).toEqual(existing);
  });
  test("without SETTINGS_FILE it refuses to run unless --confirm is given", () => {
    const home = mkdtempSync(join(tmpdir(), "fv-home-"));
    const script = join(import.meta.dir, "..", "scripts", "install-hook.ts");
    const env = { ...process.env, HOME: home };
    delete (env as Record<string, string | undefined>).SETTINGS_FILE;
    const r = Bun.spawnSync([process.execPath, script], { env });
    expect(r.exitCode).toBe(2);
    expect(existsSync(join(home, ".claude"))).toBe(false);
  });
  test("the script writes a backup and works on SETTINGS_FILE", () => {
    const d = mkdtempSync(join(tmpdir(), "fv-settings-"));
    const file = join(d, "settings.json");
    writeFileSync(file, JSON.stringify(existing));
    const script = join(import.meta.dir, "..", "scripts", "install-hook.ts");
    const r = Bun.spawnSync([process.execPath, script], { env: { ...process.env, SETTINGS_FILE: file } });
    expect(r.exitCode).toBe(0);
    const after = JSON.parse(readFileSync(file, "utf8"));
    expect(after.hooks.SessionEnd[0].hooks[0].command).toContain("fleet-status-hook.sh");
    expect(readdirSync(d).some((n) => n.startsWith("settings.json.fleet-viewer-backup-"))).toBe(true);
    Bun.spawnSync([process.execPath, script, "--remove"], { env: { ...process.env, SETTINGS_FILE: file } });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(existing);
  });
});
