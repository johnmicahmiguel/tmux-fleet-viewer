import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { costOf, normalizeModel, priceFor } from "../src/pricing.ts";
import {
  BLOCK_MS,
  HOUR_MS,
  UsageScanner,
  UsageService,
  activeBlock,
  buildBlocks,
  groupForCwd,
  lastWeekStart,
  parseUsageLine,
  parseWeekAnchor,
  projectDirFor,
  summarize,
  type UsageRecord,
} from "../src/usage.ts";
import type { RegistryEntry } from "../src/conductors.ts";

const tmp = mkdtempSync(join(tmpdir(), "fleet-usage-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

interface LineOpts {
  id?: string;
  req?: string;
  at: string | number;
  model?: string;
  input?: number;
  output?: number;
  read?: number;
  write?: number;
  write1h?: number;
  cwd?: string;
  speed?: string;
}
function line(o: LineOpts): string {
  return JSON.stringify({
    type: "assistant",
    requestId: o.req ?? `req_${o.id ?? "x"}`,
    timestamp: typeof o.at === "number" ? new Date(o.at).toISOString() : o.at,
    cwd: o.cwd ?? "/Users/x/Documents/repo",
    message: {
      id: o.id ?? "msg_x",
      model: o.model ?? "claude-opus-5-5",
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
      usage: {
        input_tokens: o.input ?? 10,
        output_tokens: o.output ?? 100,
        cache_read_input_tokens: o.read ?? 1000,
        cache_creation_input_tokens: o.write ?? 0,
        cache_creation: { ephemeral_5m_input_tokens: (o.write ?? 0) - (o.write1h ?? 0), ephemeral_1h_input_tokens: o.write1h ?? 0 },
        speed: o.speed ?? "standard",
      },
    },
  });
}

describe("pricing", () => {
  test("exact prices and cache multipliers", () => {
    // 1M of each kind on Opus 5.5: 4 + 20 + 0.2 + 5 (1.25x) + 8 (2x) = 37.2
    expect(costOf("claude-opus-5-5", { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite5m: 1e6, cacheWrite1h: 1e6 })).toBeCloseTo(37.2, 6);
    expect(costOf("claude-fable-5-2", { input: 0, output: 1e6, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 })).toBe(40);
  });
  test("fast mode doubles the price", () => {
    const t = { input: 1e6, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
    expect(costOf("claude-opus-5-5", t, true)).toBe(8);
  });
  test("ids are normalized; unknown families guess, unknown models give null", () => {
    expect(normalizeModel("claude-sonnet-4-5-20250929")).toBe("claude-sonnet-4-5");
    expect(normalizeModel("us.anthropic.claude-opus-4-8")).toBe("claude-opus-4-8");
    expect(priceFor("claude-opus-4-8[1m]")?.exact).toBe(true);
    expect(priceFor("claude-opus-9")?.exact).toBe(false);
    expect(priceFor("gpt-5")).toBeNull();
    expect(costOf("gpt-5", { input: 1, output: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 })).toBeNull();
  });
});

describe("parseUsageLine", () => {
  test("reads tokens, the 1 hour write share and the dedupe key", () => {
    const p = parseUsageLine(line({ id: "m1", req: "r1", at: "2026-12-08T07:48:55.831Z", write: 300, write1h: 200, speed: "fast" }))!;
    expect(p.key).toBe("m1:r1");
    expect(p.at).toBe(Date.parse("2026-12-08T07:48:55.831Z"));
    expect(p.t).toEqual({ input: 10, output: 100, cacheRead: 1000, cacheWrite1h: 200, cacheWrite5m: 100 });
    expect(p.fast).toBe(true);
  });
  test("skips other lines, bad JSON, synthetic replies and empty usage", () => {
    expect(parseUsageLine('{"type":"user","message":{"content":"usage assistant"}}')).toBeNull();
    expect(parseUsageLine('{"type":"assistant","usage"')).toBeNull();
    expect(parseUsageLine(line({ at: 1, model: "<synthetic>" }))).toBeNull();
    expect(parseUsageLine(line({ at: 1, input: 0, output: 0, read: 0 }))).toBeNull();
    expect(parseUsageLine(line({ at: "not a date" }))).toBeNull();
  });
  test("project folder names follow Claude Code's rule", () => {
    expect(projectDirFor("/Users/alex/.claude")).toBe("-Users-alex--claude");
    expect(projectDirFor("/a/b_c d")).toBe("-a-b-c-d");
  });
});

describe("UsageScanner", () => {
  const now = Date.now(); // the real clock: file times decide when a file has settled
  const root = join(tmp, "projects");
  const proj = join(root, "-Users-x-Documents-repo");
  const sess = "11111111-2222-3333-4444-555555555555";
  const file = join(proj, `${sess}.jsonl`);
  mkdirSync(join(proj, sess, "subagents"), { recursive: true });

  test("reads whole lines, dedupes split replies, counts subagents for the parent session", async () => {
    const a = line({ id: "m1", at: now - HOUR_MS });
    // One API reply is written as several lines with the same ids.
    writeFileSync(file, `{"type":"user"}\n${a}\n${a}\n${line({ id: "m2", at: now - 30 * 60_000 })}\n${line({ id: "m3", at: now - 60_000 }).slice(0, 40)}`);
    writeFileSync(join(proj, sess, "subagents", "agent-1.jsonl"), `${line({ id: "s1", at: now - 10 * 60_000, model: "claude-haiku-5-5" })}\n`);
    const s = new UsageScanner({ root, chunkBytes: 64 });
    const st = await s.refresh(now);
    expect(st.files).toBe(2);
    expect(s.records().map((r) => r.session)).toEqual([sess, sess, sess]);
    expect(s.records().map((r) => r.model)).toEqual(["claude-opus-5-5", "claude-opus-5-5", "claude-haiku-5-5"]);
    expect(s.newestSession("-Users-x-Documents-repo")?.session).toBe(sess);

    // The half-written last line is finished later: it is read once, nothing twice.
    appendFileSync(file, `${line({ id: "m3", at: now - 60_000 }).slice(40)}\n`);
    const st2 = await s.refresh(now + 1000);
    expect(st2.readFiles).toBe(1);
    expect(s.records()).toHaveLength(4);
    const st3 = await s.refresh(now + 2000);
    expect(st3.readFiles).toBe(0);
    expect(st3.bytes).toBe(0);
    expect(s.records()).toHaveLength(4);
  });

  test("a settled file whose last line has no new line still counts, once", async () => {
    const f = join(proj, "22222222-0000-0000-0000-000000000000.jsonl");
    writeFileSync(f, line({ id: "nl1", at: now - HOUR_MS }));
    const s = new UsageScanner({ root });
    await s.refresh(now); // just written: wait for the new line
    expect(s.records().some((r) => r.session.startsWith("2222"))).toBe(false);
    await s.refresh(now + 3 * 60_000); // no change for 3 minutes: complete
    expect(s.records().filter((r) => r.session.startsWith("2222"))).toHaveLength(1);
    expect((await s.refresh(now + 4 * 60_000)).bytes).toBe(0);
    rmSync(f);
  });

  test("a rewritten file is read again without double counting", async () => {
    const s = new UsageScanner({ root });
    await s.refresh(now);
    const before = s.records().length;
    writeFileSync(file, `${line({ id: "m1", at: now - HOUR_MS })}\n`); // shorter than before
    await s.refresh(now + 1000);
    expect(s.records()).toHaveLength(before);
  });

  test("drops records and files older than the window", async () => {
    const old = join(proj, "old.jsonl");
    writeFileSync(old, `${line({ id: "o1", at: now - 20 * 24 * HOUR_MS })}\n`);
    const s = new UsageScanner({ root, retainMs: 15 * 24 * HOUR_MS });
    await s.refresh(now);
    expect(s.records().some((r) => r.session === "old")).toBe(false);
    rmSync(old);
  });

  test("a missing root is an empty answer", async () => {
    const s = new UsageScanner({ root: join(tmp, "nope") });
    expect((await s.refresh(now)).files).toBe(0);
    expect(s.records()).toEqual([]);
  });
});

const rec = (at: number, cost: number, over: Partial<UsageRecord> = {}): UsageRecord => ({
  at,
  model: "claude-opus-5-5",
  fast: false,
  t: { input: 0, output: 1000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 },
  cost,
  session: "s1",
  cwd: "/Users/x/Documents/repo",
  ...over,
});

describe("5 hour windows", () => {
  const h0 = Date.parse("2026-12-08T04:00:00Z");
  test("start at the hour, end after 5 hours or after a 5 hour gap", () => {
    const b = buildBlocks([rec(h0 + 10 * 60_000, 1), rec(h0 + 4 * HOUR_MS, 2), rec(h0 + 5 * HOUR_MS + 1, 3), rec(h0 + 11 * HOUR_MS, 4)]);
    expect(b.map((x) => [x.start - h0, x.totals.cost])).toEqual([
      [0, 3],
      [5 * HOUR_MS, 3],
      [11 * HOUR_MS, 4],
    ]);
    expect(b[0].end - b[0].start).toBe(BLOCK_MS);
  });
  test("the active window is the last one while it is open", () => {
    const b = buildBlocks([rec(h0 + 60_000, 1)]);
    expect(activeBlock(b, h0 + HOUR_MS)).toBe(b[0]);
    expect(activeBlock(b, h0 + BLOCK_MS)).toBeNull();
    expect(activeBlock([], h0)).toBeNull();
  });
});

describe("week anchor", () => {
  test("parses and finds the last reset", () => {
    expect(parseWeekAnchor("thu 09:00")).toEqual({ day: 4, hour: 9, minute: 0 });
    expect(parseWeekAnchor("Thursday 9:30")).toEqual({ day: 4, hour: 9, minute: 30 });
    expect(parseWeekAnchor("someday")).toBeNull();
    expect(parseWeekAnchor("thu 25:00")).toBeNull();
    expect(parseWeekAnchor(undefined)).toBeNull();
    const now = new Date(2026, 11, 8, 12, 0).getTime(); // Tuesday, local time
    const start = new Date(lastWeekStart({ day: 4, hour: 9, minute: 0 }, now));
    expect([start.getDay(), start.getDate(), start.getHours()]).toEqual([4, 3, 9]);
    // On the reset day before the reset time, the week started 7 days ago.
    const thu = new Date(2026, 11, 10, 8, 0).getTime();
    expect(new Date(lastWeekStart({ day: 4, hour: 9, minute: 0 }, thu)).getDate()).toBe(3);
  });
});

describe("summarize", () => {
  const registry = new Map<string, RegistryEntry>([
    ["demo", { slug: "demo", name: "Demo web app", path: "/Users/x/Documents/v2demo", repo: null, extraPaths: ["/Users/x/Documents/v3demo"] }],
    ["v3demo", { slug: "v3demo", name: "nested", path: "/Users/x/Documents/v3demo/packages", repo: null, extraPaths: [] }],
  ]);
  test("groups by the longest registry path, worktree folders and extra repos included", () => {
    expect(groupForCwd("/Users/x/Documents/v2demo", registry).conductor).toBe("demo");
    expect(groupForCwd("/Users/x/Documents/v3demo-wt/feature", registry).conductor).toBe("demo");
    expect(groupForCwd("/Users/x/Documents/v3demo/packages/a", registry).conductor).toBe("v3demo");
    expect(groupForCwd("/Users/x/Documents/v2demox", registry).conductor).toBeNull();
    expect(groupForCwd("/private/tmp/claude-501/s/1/scratchpad/app", registry).label).toBe("Temporary and scratch folders");
    expect(groupForCwd("/Users/x/Documents/other/app", registry).label).toBe("other/app");
  });

  test("window, peak, days, groups and live sessions", () => {
    const now = new Date(2026, 11, 8, 15, 30).getTime();
    const today = new Date(2026, 11, 8, 14, 0).getTime();
    const records = [
      rec(now - 3 * 24 * HOUR_MS, 10, { session: "old", cwd: "/Users/x/Documents/v2demo" }), // the peak window
      rec(today + 5 * 60_000, 2, { session: "a", cwd: "/Users/x/Documents/v2demo" }),
      rec(today + 60 * 60_000, 3, { session: "b", cwd: "/Users/x/Documents/other" }),
    ];
    const s = summarize(records, now, {
      registry,
      weekAnchor: null,
      live: [
        { session: "demo-x", conductor: "demo", paneId: "%1", cwd: null, agentSession: "a" },
        { session: "other-1", conductor: null, paneId: "%2", cwd: "/Users/x/Documents/other", agentSession: null },
        { session: "other-2", conductor: null, paneId: "%3", cwd: "/Users/x/Documents/other", agentSession: null },
        { session: "lost", conductor: null, paneId: "%4", cwd: null, agentSession: null },
      ],
      newestSession: (d) => (d === projectDirFor("/Users/x/Documents/other") ? { session: "b" } : null),
    });
    expect(s.window.active).toBe(true);
    expect(s.window.totals.cost).toBe(5);
    expect(s.window.peak?.cost).toBe(10);
    expect(s.window.ofPeak).toBe(0.5);
    expect(s.window.resetAt! - s.window.start!).toBe(BLOCK_MS);
    expect(s.week.totals.cost).toBe(15);
    expect(s.week.mode).toBe("rolling");
    expect(s.days).toHaveLength(14);
    expect(s.days[0].cost).toBe(5);
    // Sorted by the current window first: "other" spent 3 in it, demo 2.
    expect(s.groups.map((g) => g.label)).toEqual(["Documents/other", "Demo web app"]);
    expect(s.groups[1]).toMatchObject({ conductor: "demo", sessions: 2 });
    expect(s.groups[1].week.cost).toBe(12);
    const by = Object.fromEntries(s.sessions.map((x) => [x.session, x]));
    expect(by["demo-x"]).toMatchObject({ claudeSession: "a", via: "agents" });
    expect(by["demo-x"].window.cost).toBe(2);
    expect(by["other-1"]).toMatchObject({ claudeSession: "b", via: "folder, shared" });
    expect(by["lost"]).toMatchObject({ claudeSession: null, via: "none" });
    expect(by["lost"].today.calls).toBe(0);
  });

  test("no records: idle window, zero totals, no crash", () => {
    const s = summarize([], Date.now(), { registry, live: [], weekAnchor: parseWeekAnchor("mon 00:00") });
    expect(s.window.active).toBe(false);
    expect(s.window.ofPeak).toBeNull();
    expect(s.week.mode).toBe("anchored");
    expect(s.week.resetAt).not.toBeNull();
    expect(s.groups).toEqual([]);
  });

  test("unknown models count as tokens only and are named", () => {
    const s = summarize([rec(Date.now() - 60_000, 0, { model: "gpt-5", cost: null })], Date.now(), { registry, live: [], weekAnchor: null });
    expect(s.unknownModels).toEqual(["gpt-5"]);
    expect(s.week.totals.unpriced).toBe(1000);
  });

  test("long folder lists end in one row for the rest", () => {
    const now = Date.now();
    const records = Array.from({ length: 30 }, (_, i) => rec(now - 60_000, i + 1, { session: `s${i}`, cwd: `/Users/x/f${i}` }));
    const s = summarize(records, now, { registry, live: [], weekAnchor: null, maxGroups: 5 });
    expect(s.groups).toHaveLength(5);
    expect(s.groups[4].label).toBe("26 other folders");
    expect(s.groups.reduce((n, g) => n + g.week.cost, 0)).toBe((30 * 31) / 2);
  });
});

describe("UsageService", () => {
  test("scans at most once per interval and shares one scan", async () => {
    let scans = 0;
    const scanner = new UsageScanner({ root: join(tmp, "empty") });
    const orig = scanner.refresh.bind(scanner);
    scanner.refresh = async (now?: number) => {
      scans++;
      return orig(now);
    };
    const svc = new UsageService({ scanner, registry: () => new Map(), live: async () => [], refreshMs: 1000 });
    await Promise.all([svc.report(10_000), svc.report(10_000)]);
    await svc.report(10_500);
    expect(scans).toBe(1);
    await svc.report(11_500);
    expect(scans).toBe(2);
  });
  test("a failing live list does not break the report", async () => {
    const svc = new UsageService({
      scanner: new UsageScanner({ root: join(tmp, "empty") }),
      registry: () => new Map(),
      live: async () => {
        throw new Error("tmux down");
      },
    });
    expect((await svc.report()).sessions).toEqual([]);
  });
});
