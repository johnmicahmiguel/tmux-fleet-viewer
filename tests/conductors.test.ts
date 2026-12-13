import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConductorStore, groupSession, indexRowsBySession, parseRegistry, parseRunsMd } from "../src/conductors.ts";

const fixtures = join(import.meta.dir, "..", "fixtures");

describe("parseRunsMd", () => {
  const rows = parseRunsMd(readFileSync(join(fixtures, "runs-sample.md"), "utf8"), "demo");
  test("reads every data row of every table", () => {
    expect(rows.map((r) => r.slug)).toEqual(["first-task", "no-session", "none-session", "reused", "reused-again", "short", "second-table"]);
  });
  test("maps columns by header name", () => {
    expect(rows[0]).toEqual({ conductor: "demo", slug: "first-task", branch: "feat/a", tmux: "demo-first-task", status: "done", result: "First result", updated: "2026-12-01 10:00" });
  });
  test("dash and none mean no session", () => {
    expect(rows[1].tmux).toBeNull();
    expect(rows[2].tmux).toBeNull();
  });
  test("free text status, escaped pipe, missing trailing pipe", () => {
    expect(rows[4].status).toBe("running, parked (read-only)");
    expect(rows[4].result).toBe("New run with a pipe | inside");
    expect(rows[4].updated).toBe("2026-12-03 09:00");
  });
  test("short rows fill missing cells with empty text", () => {
    expect(rows[5]).toMatchObject({ slug: "short", branch: "x", tmux: null, status: "" });
  });
  test("table with no separator row", () => {
    expect(rows[6].tmux).toBe("demo-second");
  });
  test("later rows win for a reused session name", () => {
    expect(indexRowsBySession(rows).get("demo-reused")?.slug).toBe("reused-again");
  });
  test("empty and non-table input", () => {
    expect(parseRunsMd("", "x")).toEqual([]);
    expect(parseRunsMd("# title\nno table here", "x")).toEqual([]);
  });
});

describe("parseRegistry", () => {
  test("reads the fixture copy", () => {
    const reg = parseRegistry(readFileSync(join(fixtures, "projects.json"), "utf8"));
    expect(reg.size).toBe(3);
    expect(reg.get("acme-api")?.name).toBe("Acme API");
    expect(reg.get("demo-web")?.extraPaths).toEqual(["/Users/alex/code/demo-docs"]);
  });
  test("skips bad entries and bad JSON", () => {
    const reg = parseRegistry(JSON.stringify([{ slug: "a", name: "A" }, { name: "no slug" }, null, 5, { slug: "b" }]));
    expect([...reg.keys()]).toEqual(["a", "b"]);
    expect(reg.get("b")?.name).toBe("b");
    expect(parseRegistry("{not json").size).toBe(0);
  });
  test("accepts {conductors: [...]}", () => {
    expect(parseRegistry(JSON.stringify({ conductors: [{ slug: "z" }] })).has("z")).toBe(true);
  });
});

describe("groupSession", () => {
  const rows = indexRowsBySession(parseRunsMd("| slug | tmux | status |\n| a | odd-name | running |", "demo"));
  const slugs = ["shop", "shop-web", "acme", "demo"];
  test("runs.md exact match wins", () => {
    expect(groupSession("odd-name", rows, slugs)).toMatchObject({ conductor: "demo", via: "runs.md" });
  });
  test("longest slug prefix wins, not the first hyphen", () => {
    expect(groupSession("shop-web-fix-login", rows, slugs)).toMatchObject({ conductor: "shop-web", via: "prefix" });
    expect(groupSession("shop-other", rows, slugs)).toMatchObject({ conductor: "shop" });
  });
  test("prefix must end at a hyphen", () => {
    expect(groupSession("acmex-task", rows, slugs)).toMatchObject({ conductor: null, via: "none" });
  });
  test("exact slug name", () => {
    expect(groupSession("demo", rows, slugs).conductor).toBe("demo");
  });
  test("no match goes to Other", () => {
    expect(groupSession("devserver", rows, slugs)).toMatchObject({ conductor: null });
  });
});

describe("ConductorStore", () => {
  test("reads runs.md files and re-reads only on change", () => {
    const dir = mkdtempSync(join(tmpdir(), "fv-test-"));
    mkdirSync(join(dir, "alpha"));
    mkdirSync(join(dir, "beta")); // no runs.md, still a slug
    writeFileSync(join(dir, "alpha", "runs.md"), "| slug | tmux | status |\n|---|---|---|\n| t1 | alpha-t1 | running |\n");
    const reg = join(dir, "fleet.json");
    writeFileSync(reg, JSON.stringify([{ slug: "gamma", name: "Gamma" }]));
    const store = new ConductorStore(dir, reg, 0);
    store.refresh(1);
    expect(store.allRows().map((r) => r.tmux)).toEqual(["alpha-t1"]);
    expect(store.allSlugs().sort()).toEqual(["alpha", "beta", "gamma"]);
    expect(store.registry().get("gamma")?.name).toBe("Gamma");
  });
  test("missing folder and registry are empty, not errors", () => {
    const store = new ConductorStore("/nonexistent/fv", "/nonexistent/fleet.json", 0);
    store.refresh(1);
    expect(store.allRows()).toEqual([]);
    expect(store.allSlugs()).toEqual([]);
  });
});
