// Collapsible sections on the Live and Ports tabs: closed by default, the open
// state kept in localStorage, so reloads and live updates keep what you opened.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHandler } from "../src/server.ts";

const ROOT = join(import.meta.dir, "..");
const code = readFileSync(join(ROOT, "public", "collapse.js"), "utf8");

interface Store {
  isOpen(k: string): boolean;
  set(k: string, on: boolean): void;
  toggle(k: string): boolean;
  setAll(keys: string[], on: boolean): void;
  allOpen(keys: string[]): boolean;
}
interface Api {
  create(name: string, storage: unknown): Store;
  statusCounts(tiles: { status: string }[]): Record<string, number>;
}
const load = (): Api => new Function(`${code}\nreturn FleetCollapse;`)() as Api;

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, String(v)),
  };
}

describe("open state of grouped sections", () => {
  test("every section starts closed", () => {
    const s = load().create("live", memoryStorage());
    expect(s.isOpen("fleet-viewer")).toBe(false);
    expect(s.isOpen("")).toBe(false);
  });
  test("an opened section stays open after a reload (a new store on the same storage)", () => {
    const storage = memoryStorage();
    const a = load().create("live", storage);
    expect(a.toggle("fleet-viewer")).toBe(true);
    const b = load().create("live", storage);
    expect(b.isOpen("fleet-viewer")).toBe(true);
    expect(b.isOpen("demo")).toBe(false);
    expect(JSON.parse(storage.data.get("fleet.open.live")!)).toEqual(["fleet-viewer"]);
  });
  test("reading the state many times (as each live update does) never closes a section", () => {
    const s = load().create("live", memoryStorage());
    s.set("a", true);
    for (let i = 0; i < 100; i++) expect(s.isOpen("a")).toBe(true);
  });
  test("closing works and is saved", () => {
    const storage = memoryStorage();
    const s = load().create("live", storage);
    s.set("a", true);
    s.toggle("a");
    expect(load().create("live", storage).isOpen("a")).toBe(false);
  });
  test("expand all and collapse all", () => {
    const storage = memoryStorage();
    const s = load().create("ports", storage);
    const keys = ["p1", "p2", "other"];
    expect(s.allOpen(keys)).toBe(false);
    s.setAll(keys, true);
    expect(s.allOpen(keys)).toBe(true);
    expect(load().create("ports", storage).allOpen(keys)).toBe(true);
    s.setAll(keys, false);
    expect(keys.some((k) => s.isOpen(k))).toBe(false);
    expect(s.allOpen([])).toBe(false);
  });
  test("each tab has its own state", () => {
    const storage = memoryStorage();
    load().create("live", storage).set("x", true);
    expect(load().create("ports", storage).isOpen("x")).toBe(false);
  });
  test("bad saved data, no storage or a storage that throws: all closed, no error", () => {
    expect(load().create("live", memoryStorage({ "fleet.open.live": "{not json" })).isOpen("a")).toBe(false);
    expect(load().create("live", memoryStorage({ "fleet.open.live": '{"a":1}' })).isOpen("a")).toBe(false);
    expect(load().create("live", memoryStorage({ "fleet.open.live": '["a", 5, null]' })).isOpen("a")).toBe(true);
    const none = load().create("live", null);
    none.set("a", true);
    expect(none.isOpen("a")).toBe(true);
    const throwing = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("full"); } };
    const t = load().create("live", throwing);
    expect(() => t.set("a", true)).not.toThrow();
    expect(t.isOpen("a")).toBe(true);
  });
  test("the saved list has a size limit", () => {
    const storage = memoryStorage();
    const s = load().create("live", storage);
    s.setAll(Array.from({ length: 800 }, (_, i) => `k${i}`), true);
    expect(JSON.parse(storage.data.get("fleet.open.live")!).length).toBe(500);
  });
  test("status counts for a closed section header", () => {
    const c = load().statusCounts([{ status: "waiting" }, { status: "working" }, { status: "working" }, { status: "idle" }, { status: "bogus" }]);
    expect(c).toEqual({ waiting: 1, working: 2, idle: 1, unknown: 0 });
  });
});

describe("page wiring", () => {
  const handle = createHandler({ port: 4797, collector: { snapshot: async () => ({}) as never, detail: async () => null } });
  test("collapse.js is served as JavaScript", async () => {
    const res = await handle(new Request("http://127.0.0.1:4797/collapse.js", { headers: { host: "127.0.0.1:4797" } }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toStartWith("text/javascript");
  });
  test("the page loads collapse.js before app.js", () => {
    const html = readFileSync(join(ROOT, "public", "index.html"), "utf8");
    const a = html.indexOf('<script src="/collapse.js" defer></script>');
    const b = html.indexOf('<script src="/app.js" defer></script>');
    expect(a).toBeGreaterThan(0);
    expect(a).toBeLessThan(b);
  });
  test("app.js keeps the open state only through FleetCollapse, and section headers are buttons with aria-expanded", () => {
    const js = readFileSync(join(ROOT, "public", "app.js"), "utf8");
    expect(js).toContain('FleetCollapse.create("live"');
    expect(js).toContain('FleetCollapse.create("ports"');
    expect(js).toContain('btn.setAttribute("aria-expanded", String(open))');
    expect(js).not.toMatch(/localStorage\.(getItem|setItem)/);
  });
});
