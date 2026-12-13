import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { applyEnvFile, describeSettings, envFilePath, parseEnvFile } from "../src/config.ts";

const dir = mkdtempSync(join(tmpdir(), "fv-config-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("env file parsing", () => {
  test("reads PORT and FLEET_* keys, comments, quotes, export and ~", () => {
    const p = parseEnvFile(
      [
        "# a comment",
        "",
        "PORT=4800",
        "FLEET_AGENTS=0  # inline comment",
        'FLEET_GROUPS_DIR="/Users/x/my groups"',
        "export FLEET_PORTS='0'",
        "FLEET_REGISTRY=~/lists/projects.json",
      ].join("\n"),
    );
    expect(Object.fromEntries(p.values)).toEqual({
      PORT: "4800",
      FLEET_AGENTS: "0",
      FLEET_GROUPS_DIR: "/Users/x/my groups",
      FLEET_PORTS: "0",
      FLEET_REGISTRY: join(homedir(), "lists/projects.json"),
    });
    expect(p.skipped).toEqual([]);
  });
  test("skips other keys, FLEET_CONFIG_DIR and lines that are not KEY=VALUE", () => {
    const p = parseEnvFile("HOME=/evil\nPATH=/x\nFLEET_CONFIG_DIR=/y\njust words\n=nothing\nfleet_lower=1\n");
    expect(p.values.size).toBe(0);
    expect(p.skipped.map((s) => s.line)).toEqual([1, 2, 3, 4, 5, 6]);
  });
  test("later lines win and CRLF works", () => {
    expect(parseEnvFile("PORT=1\r\nPORT=2\r\n").values.get("PORT")).toBe("2");
  });
});

describe("applying the env file", () => {
  test("fills in unset keys only: the environment wins", () => {
    writeFileSync(join(dir, "env"), "PORT=4800\nFLEET_AGENTS=0\nFLEET_PORTS=0\nFLEET_USAGE=0\n");
    const env: Record<string, string | undefined> = { FLEET_CONFIG_DIR: dir, PORT: "4900", FLEET_PORTS: "" };
    const r = applyEnvFile(env);
    expect(r.found).toBe(true);
    expect(r.file).toBe(join(dir, "env"));
    expect(env.PORT).toBe("4900");
    expect(env.FLEET_AGENTS).toBe("0");
    expect(env.FLEET_PORTS).toBe("0"); // an empty value counts as unset
    expect(r.overridden).toEqual(["PORT"]);
    expect(r.applied.sort()).toEqual(["FLEET_AGENTS", "FLEET_PORTS", "FLEET_USAGE"]);
  });
  test("no file is fine", () => {
    const env: Record<string, string | undefined> = { FLEET_CONFIG_DIR: join(dir, "missing") };
    expect(applyEnvFile(env)).toMatchObject({ found: false, applied: [] });
    expect(env).toEqual({ FLEET_CONFIG_DIR: join(dir, "missing") });
  });
  test("the default location is ~/.config/tmux-fleet-viewer/env", () => {
    expect(envFilePath({})).toBe(join(homedir(), ".config", "tmux-fleet-viewer", "env"));
  });
  test("the settings summary names each source", () => {
    writeFileSync(join(dir, "env"), "FLEET_AGENTS=0\nBAD LINE\n");
    const env: Record<string, string | undefined> = { FLEET_CONFIG_DIR: dir, PORT: "4747" };
    const lines = describeSettings(env, applyEnvFile(env));
    expect(lines.find((l) => l.startsWith("FLEET_AGENTS"))).toContain("0  (env file)");
    expect(lines.find((l) => l.startsWith("PORT"))).toContain("4747  (environment)");
    expect(lines.find((l) => l.startsWith("FLEET_PORTS"))).toContain("on  (default)");
    expect(lines.some((l) => l.includes("line 2 skipped"))).toBe(true);
  });
});
