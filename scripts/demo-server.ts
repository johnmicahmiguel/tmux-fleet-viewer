// Demo server with fake data only, for the README screenshots.
//
// It runs no tmux, reads no Claude transcripts from your home folder and scans
// no real ports. The tmux panes, the screens, the groups, the transcripts and
// the port list below are all made up, so nothing from this Mac can show.
//
// Usage: bun scripts/demo-server.ts        (http://127.0.0.1:4790/)
//        PORT=4791 bun scripts/demo-server.ts
//        bun scripts/demo-server.ts --first-run   (no sessions, not set up yet)

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Collector } from "../src/collector.ts";
import { ConductorStore, indexRowsBySession } from "../src/conductors.ts";
import type { ExecResult } from "../src/exec.ts";
import { MergeCache } from "../src/git.ts";
import { Hub } from "../src/hub.ts";
import { PortsService } from "../src/ports.ts";
import { BIND_HOST, createHandler } from "../src/server.ts";
import { FIELD_SEP, type TmuxRunner } from "../src/tmux.ts";
import { UsageScanner, UsageService, projectDirFor } from "../src/usage.ts";

const ROOT = resolve(import.meta.dir, "..");
const PORT = Number(process.env.PORT ?? "4790");
const screen = (name: string) => readFileSync(join(ROOT, "fixtures", "screens", `${name}.txt`), "utf8");
const HOME = "/Users/alex/code";
const FIRST_RUN = process.argv.includes("--first-run");

// ---------------------------------------------------------------------------
// Fake tmux

interface FakePane {
  session: string;
  command: string;
  screen: string;
  cwd: string;
  pid: number;
  ageS: number; // seconds since the last output
}

const PANES: FakePane[] = [
  { session: "acme-api-fix-login", command: "claude", screen: screen("claude-working"), cwd: `${HOME}/acme-api`, pid: 4101, ageS: 2 },
  { session: "acme-api-rate-limit", command: "claude", screen: screen("claude-permission"), cwd: `${HOME}/acme-api-wt/rate-limit`, pid: 4102, ageS: 95 },
  { session: "acme-api-dev", command: "node", screen: screen("devserver"), cwd: `${HOME}/acme-api`, pid: 4103, ageS: 40 },
  { session: "demo-web-search", command: "claude", screen: screen("claude-working"), cwd: `${HOME}/demo-web`, pid: 4201, ageS: 1 },
  { session: "demo-web-onboarding", command: "claude", screen: screen("claude-trust"), cwd: `${HOME}/demo-web-wt/onboarding`, pid: 4202, ageS: 300 },
  { session: "demo-web-cart", command: "claude", screen: screen("claude-idle"), cwd: `${HOME}/demo-web-wt/cart`, pid: 4203, ageS: 1800 },
  { session: "blog-draft", command: "claude", screen: screen("claude-idle"), cwd: `${HOME}/blog`, pid: 4301, ageS: 600 },
  { session: "scratch", command: "zsh", screen: screen("shell-prompt"), cwd: `${HOME}/scratch`, pid: 4401, ageS: 7200 },
  { session: "release-check", command: "bash", screen: screen("shell-yn"), cwd: `${HOME}/acme-api`, pid: 4402, ageS: 120 },
];

const started = Math.floor(Date.now() / 1000) - 3 * 3600;
const MARK = "\u001eFLEETVIEW-PANE ";

const fakeTmux: TmuxRunner = async (cmds) => {
  const now = Math.floor(Date.now() / 1000);
  const out: string[] = [];
  for (const cmd of cmds) {
    if (cmd[0] === "list-panes") {
      if (FIRST_RUN) continue;
      PANES.forEach((p, i) => {
        out.push(
          [p.session, `$${i}`, "0", "0", `%${i}`, String(p.pid), p.command, String(now - p.ageS), "100", "30", "0", "0", "0", "0", String(started + i), "999", p.cwd].join(FIELD_SEP),
        );
      });
    } else if (cmd[0] === "display-message") {
      out.push(`${MARK}${cmd[3]}`);
    } else if (cmd[0] === "capture-pane") {
      const id = cmd[cmd.indexOf("-t") + 1];
      out.push(PANES[Number(id.slice(1))]?.screen.replace(/\n$/, "") ?? "");
    }
  }
  return { ok: true, code: 0, stdout: `${out.join("\n")}\n`, stderr: "" };
};

// ---------------------------------------------------------------------------
// Fake groups, project list and transcripts, in a temporary folder

const tmp = mkdtempSync(join(tmpdir(), "fleet-viewer-demo-"));
const groups = join(tmp, "groups");
const runsHeader = "| slug | branch | tmux | status | result | updated |\n|---|---|---|---|---|---|\n";
mkdirSync(join(groups, "acme-api"), { recursive: true });
mkdirSync(join(groups, "demo-web"), { recursive: true });
mkdirSync(join(groups, "blog"), { recursive: true });
writeFileSync(
  join(groups, "acme-api", "runs.md"),
  runsHeader +
    "| fix-login | feat/fix-login | acme-api-fix-login | running | | 2026-01-05 10:00 |\n" +
    "| rate-limit | feat/rate-limit | acme-api-rate-limit | running | | 2026-01-05 09:40 |\n",
);
writeFileSync(
  join(groups, "demo-web", "runs.md"),
  runsHeader +
    "| search | feat/search | demo-web-search | running | | 2026-01-05 10:05 |\n" +
    "| cart | feat/cart | demo-web-cart | done | PR #12 merged | 2026-01-05 08:20 |\n",
);

const projects = join(ROOT, "fixtures", "projects.json");
const transcripts = join(tmp, "transcripts");
const DAY = 24 * 3600_000;
let n = 0;
function writeTranscript(cwd: string, perDay: number[], model: string): void {
  const dir = join(transcripts, projectDirFor(cwd));
  mkdirSync(dir, { recursive: true });
  const lines: string[] = [];
  const now = Date.now();
  perDay.forEach((count, daysAgo) => {
    for (let i = 0; i < count; i++) {
      n++;
      const at = now - daysAgo * DAY - (i * 7 + 3) * 60_000;
      lines.push(
        JSON.stringify({
          type: "assistant",
          requestId: `req_demo_${n}`,
          timestamp: new Date(at).toISOString(),
          cwd,
          message: {
            id: `msg_demo_${n}`,
            model,
            role: "assistant",
            content: [{ type: "text", text: "demo" }],
            usage: { input_tokens: 40, output_tokens: 900, cache_read_input_tokens: 60_000, cache_creation_input_tokens: 4000, cache_creation: { ephemeral_5m_input_tokens: 4000, ephemeral_1h_input_tokens: 0 } },
          },
        }),
      );
    }
  });
  writeFileSync(join(dir, `demo-${n}.jsonl`), `${lines.join("\n")}\n`);
}
writeTranscript(`${HOME}/acme-api`, [30, 40, 22, 35, 18, 0, 25, 30, 12, 20, 28, 9, 15, 22], "claude-opus-5-5");
writeTranscript(`${HOME}/demo-web`, [25, 18, 30, 12, 26, 10, 0, 14, 20, 8, 16, 12, 6, 10], "claude-sonnet-5-5");
writeTranscript(`${HOME}/blog`, [6, 0, 4, 8, 0, 3, 2, 0, 5, 0, 2, 4, 0, 1], "claude-haiku-5-5");

// ---------------------------------------------------------------------------
// Fake ports (lsof field output; netstat "fails" so the lsof path is used)

const ok = (stdout: string): ExecResult => ({ ok: true, code: 0, stdout, stderr: "", timedOut: false });
const LISTEN = [
  [4103, "node", "127.0.0.1", 3000],
  [4103, "node", "127.0.0.1", 9229],
  [5201, "next-server", "127.0.0.1", 3001],
  [5301, "postgres", "127.0.0.1", 5432],
  [5401, "redis-server", "127.0.0.1", 6379],
  [5501, "vite", "0.0.0.0", 5173],
] as const;
const PORT_CWD: Record<number, string> = { 4103: `${HOME}/acme-api`, 5201: `${HOME}/demo-web`, 5301: "/opt/homebrew/var/postgresql", 5401: "/", 5501: `${HOME}/blog` };
const PORT_CMD: Record<number, string> = {
  4103: "node --inspect src/server.js --port 3000",
  5201: "node node_modules/.bin/next dev -p 3001",
  5301: "postgres -D /opt/homebrew/var/postgresql",
  5401: "redis-server 127.0.0.1:6379",
  5501: "node node_modules/.bin/vite --host",
};
const PARENT: Record<number, number> = { 5201: 4201, 5501: 4301 };
const ports = new PortsService(
  {
    netstat: async () => ({ ok: false, code: 1, stdout: "", stderr: "demo", timedOut: false }),
    listen: async () => ok(LISTEN.map(([pid, c, a, p]) => `p${pid}\nc${c}\nf10\ntIPv4\nn${a}:${p}\n`).join("")),
    cwd: async (pids) => ok(pids.map((p) => `p${p}\nc${LISTEN.find((x) => x[0] === p)?.[1] ?? "x"}\nfcwd\nn${PORT_CWD[p] ?? "/"}\n`).join("")),
    psInfo: async (pids) => ok(pids.map((p) => `${p}    02:14:09 ${PORT_CMD[p] ?? "x"}`).join("\n") + "\n"),
    psTree: async () => ok(["1 0", ...PANES.map((p) => `${p.pid} 1`), ...Object.entries(PARENT).map(([c, p]) => `${c} ${p}`), "5301 1", "5401 1"].join("\n") + "\n"),
    panes: async () => PANES.map((p) => ({ panePid: p.pid, sessionName: p.session })),
    sessions: () => {
      store.refresh();
      return { rows: indexRowsBySession(store.allRows()), slugs: store.allSlugs(), registry: store.registry() };
    },
    hasGit: (dir) => [`${HOME}/acme-api`, `${HOME}/demo-web`, `${HOME}/blog`].includes(dir),
  },
  5000,
);

// ---------------------------------------------------------------------------

const store = new ConductorStore(groups, projects, 0);
const collector = new Collector({ tmux: fakeTmux, store, merges: new MergeCache(), shellQuietS: 0 });
const usage = new UsageService({
  scanner: new UsageScanner({ root: transcripts }),
  registry: () => store.registry(),
  live: async () => {
    await collector.snapshot();
    return collector.liveClaude();
  },
  weekAnchor: null,
  refreshMs: 5000,
});
const hub = new Hub(collector, 2000);
let server: ReturnType<typeof Bun.serve> | null = null;
const info = () => (FIRST_RUN ? { configured: false, groups: 0, projects: 0 } : { configured: true, groups: store.allSlugs().length, projects: store.registry().size });
const handler = createHandler({ port: PORT, collector, hub, usage, ports, info, keepOpen: (req) => server?.timeout(req, 0) });
server = Bun.serve({ hostname: BIND_HOST, port: PORT, fetch: handler });
const stop = () => {
  hub.closeAll();
  server?.stop(true);
  rmSync(tmp, { recursive: true, force: true });
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
console.log(`Demo viewer with fake data on http://${BIND_HOST}:${PORT}`);
