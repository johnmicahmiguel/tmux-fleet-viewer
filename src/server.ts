// Server: bound to loopback only, with Host and Origin checks. Every route
// answers GET and HEAD only: the viewer is read-only and has no route that
// changes tmux or any process. No CORS.
//
// Loopback needs no setup: the page opens straight away. Remote access (for
// example through a Cloudflare tunnel) is off by default. With --remote (or
// FLEET_REMOTE=1) the server also accepts the hosts in allowedHosts, and each
// request that is not plain loopback must carry the remote access key: an
// "Authorization: Bearer <key>" header, or the cookie that "/?key=<key>" sets.

import { timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Collector } from "./collector.ts";
import { ConductorStore, indexRowsBySession } from "./conductors.ts";
import { Hub } from "./hub.ts";
import { MergeCache } from "./git.ts";
import { AgentsLayer, HookReader } from "./layers.ts";
import { loadAllowedHosts, loadOrCreateRemoteKey, stateDir } from "./state.ts";
import { applyEnvFile, configDir, describeSettings } from "./config.ts";
import { UsageScanner, UsageService, parseWeekAnchor, type UsageReport } from "./usage.ts";
import { PortsService, defaultPortsDeps, type PortsReport } from "./ports.ts";
import { ICON_ROUTES, iconPng, iconSvg } from "./icon.ts";

export const BIND_HOST = "127.0.0.1";
const PUBLIC_DIR = resolve(import.meta.dir, "..", "public");
// xterm.js for the detail view. If it is not installed, the page falls back to
// the colored HTML view.
const XTERM_DIR = resolve(import.meta.dir, "..", "node_modules", "@xterm", "xterm");
const VENDOR: Record<string, { file: string; type: string }> = {
  "/vendor/xterm.js": { file: join(XTERM_DIR, "lib", "xterm.js"), type: "text/javascript; charset=utf-8" },
  "/vendor/xterm.css": { file: join(XTERM_DIR, "css", "xterm.css"), type: "text/css; charset=utf-8" },
};
const STATIC: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/app.css": { file: "app.css", type: "text/css; charset=utf-8" },
  "/collapse.js": { file: "collapse.js", type: "text/javascript; charset=utf-8" },
  // Installable app (PWA). The service worker never handles /api/ (see public/sw.js).
  "/manifest.webmanifest": { file: "manifest.webmanifest", type: "application/manifest+json; charset=utf-8" },
  "/sw.js": { file: "sw.js", type: "text/javascript; charset=utf-8" },
  "/offline.html": { file: "offline.html", type: "text/html; charset=utf-8" },
};

// Icons are drawn in code (src/icon.ts) on first use, then kept in memory.
const iconCache = new Map<string, Uint8Array<ArrayBuffer>>();
function iconBody(path: string): { body: Uint8Array<ArrayBuffer> | string; type: string } | null {
  if (path === "/favicon.svg") return { body: iconSvg("favicon"), type: "image/svg+xml; charset=utf-8" };
  const spec = ICON_ROUTES[path];
  if (!spec) return null;
  let png = iconCache.get(path);
  if (!png) {
    png = iconPng(spec.size, spec.kind);
    iconCache.set(path, png);
  }
  return { body: png, type: "image/png" };
}

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "Cross-Origin-Resource-Policy": "same-origin",
};

function keyEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function respond(body: BodyInit | null, status: number, extra: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { ...SECURITY_HEADERS, ...extra } });
}

function json(data: unknown, status = 200): Response {
  return respond(JSON.stringify(data), status, { "Content-Type": "application/json; charset=utf-8" });
}

export interface AppOptions {
  port: number;
  /**
   * Remote access key. When set, the hosts in allowedHosts may reach the
   * server, and every request that is not plain loopback must carry this key.
   * When not set, remote access is off and only loopback works.
   */
  remoteKey?: string | null;
  /**
   * Extra exact hostnames (no port) that may reach the server, for example a
   * tunnel host. They are served over https by the tunnel, so their origin is
   * https://<host>. Used only when remoteKey is set. Loopback is always allowed.
   */
  allowedHosts?: string[];
  collector: Pick<Collector, "snapshot" | "detail">;
  hub?: Pick<Hub, "connect">;
  /** Claude Code usage from the local transcripts (read-only). Off when not given. */
  usage?: { report: () => Promise<UsageReport> };
  /** Listening TCP ports and the projects behind them (read-only). Off when not given. */
  ports?: { report: () => Promise<PortsReport> };
  /** Setup facts for the page's first-run hints (no paths, no secrets). */
  info?: () => SetupInfo;
  /** Lets the SSE request stay open past the server idle timeout. */
  keepOpen?: (req: Request) => void;
}

export const KEY_COOKIE = "fleet_key";
const KEY_COOKIE_MAX_AGE_S = 30 * 24 * 3600;

// Headers that a proxy or tunnel adds. A request with any of them did not come
// straight from a local program, so it needs the key even with a loopback Host.
const PROXY_HEADERS = ["cf-connecting-ip", "cf-ray", "x-forwarded-for", "x-forwarded-host", "x-real-ip", "forwarded"];

// Files with no fleet data that a browser may fetch without cookies (the web
// app manifest and its icons, and the service worker). Everything else needs
// the key on a remote request.
const OPEN_REMOTE_PATHS = new Set(["/manifest.webmanifest", "/favicon.svg", "/sw.js", "/offline.html", ...Object.keys(ICON_ROUTES)]);

function cookieValue(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

function bearer(req: Request): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  return m ? m[1] : null;
}

const KEY_NEEDED_PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Access key needed</title>
<body style="font:15px system-ui;background:#0b0d10;color:#e5e7eb;padding:24px;max-width:560px">
<h1 style="font-size:18px">Access key needed</h1>
<p>Remote access to this tmux fleet viewer needs its access key. On the Mac that runs the viewer, run <code>scripts/print-url.sh</code> and open the link it prints.</p>
</body>`;

export interface SetupInfo {
  /** True when the env file exists, so setup has run at least once. */
  configured: boolean;
  /** Number of groups (folders in the groups folder plus projects). */
  groups: number;
  /** Number of projects in the project list. */
  projects: number;
}

/** Request handler, separate from Bun.serve so tests can call it directly. */
export function createHandler(opts: AppOptions): (req: Request) => Promise<Response> {
  const remoteKey = opts.remoteKey ? opts.remoteKey : null;
  // Host header to the one origin that may come with it: loopback over http,
  // a tunnel host over https (only with remote access on).
  const loopbackHosts = new Set([`127.0.0.1:${opts.port}`, `localhost:${opts.port}`]);
  const originFor = new Map([
    [`127.0.0.1:${opts.port}`, `http://127.0.0.1:${opts.port}`],
    [`localhost:${opts.port}`, `http://localhost:${opts.port}`],
  ]);
  if (remoteKey) for (const h of opts.allowedHosts ?? []) originFor.set(h, `https://${h}`);

  return async (req: Request): Promise<Response> => {
    const method = req.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") return respond("method not allowed\n", 405, { Allow: "GET, HEAD" });
    // DNS rebinding guard.
    const host = (req.headers.get("host") ?? "").toLowerCase();
    const ownOrigin = originFor.get(host);
    if (ownOrigin === undefined) return respond("bad host\n", 403);
    // Other web pages may not read pane text.
    const origin = req.headers.get("origin");
    if (origin !== null && origin !== ownOrigin) return respond("bad origin\n", 403);
    const site = req.headers.get("sec-fetch-site");
    // A top-level page open from a link in another app or site is fine: the
    // other site cannot read the answer, and frames are refused (frame-ancestors).
    const topNav = req.headers.get("sec-fetch-mode") === "navigate" && req.headers.get("sec-fetch-dest") === "document";
    if (site !== null && site !== "same-origin" && site !== "none" && !topNav) return respond("cross-site request\n", 403);

    const url = new URL(req.url);

    // Remote access key. Plain loopback (a loopback Host and no proxy header)
    // needs nothing. Anything else needs the key, or gets refused when remote
    // access is off.
    const remote = !loopbackHosts.has(host) || PROXY_HEADERS.some((h) => req.headers.has(h));
    if (remote) {
      if (!remoteKey) return respond("remote access is off\n", 403);
      const given = url.searchParams.get("key");
      if (given !== null && url.pathname === "/") {
        // A link from print-url.sh: check the key, keep it in a cookie, and
        // drop it from the address bar.
        if (!keyEquals(given, remoteKey)) return respond(KEY_NEEDED_PAGE, 401, { "Content-Type": "text/html; charset=utf-8" });
        const secure = ownOrigin.startsWith("https:") ? "; Secure" : "";
        return respond(null, 303, {
          Location: "/",
          "Set-Cookie": `${KEY_COOKIE}=${remoteKey}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${KEY_COOKIE_MAX_AGE_S}${secure}`,
        });
      }
      const presented = bearer(req) ?? cookieValue(req, KEY_COOKIE);
      const ok = presented !== null && keyEquals(presented, remoteKey);
      if (!ok && !OPEN_REMOTE_PATHS.has(url.pathname)) {
        if (url.pathname.startsWith("/api/")) return json({ error: "access key needed" }, 401);
        return respond(KEY_NEEDED_PAGE, 401, { "Content-Type": "text/html; charset=utf-8" });
      }
    }

    if (url.pathname === "/api/stream" && opts.hub && method === "GET") {
      opts.keepOpen?.(req);
      return opts.hub.connect(req.signal, SECURITY_HEADERS);
    }
    if (url.pathname === "/api/info") {
      return json(opts.info ? opts.info() : { configured: false, groups: 0, projects: 0 });
    }
    if (url.pathname === "/api/fleet") {
      try {
        return json(await opts.collector.snapshot());
      } catch {
        return json({ error: "collect failed" }, 500);
      }
    }
    if (url.pathname === "/api/usage") {
      if (!opts.usage) return json({ error: "usage is off" }, 404);
      try {
        return json(await opts.usage.report());
      } catch {
        return json({ error: "usage scan failed" }, 500);
      }
    }
    if (url.pathname === "/api/ports") {
      if (!opts.ports) return json({ error: "ports is off" }, 404);
      try {
        return json(await opts.ports.report());
      } catch {
        return json({ error: "ports scan failed" }, 500);
      }
    }
    if (url.pathname === "/api/pane") {
      const id = url.searchParams.get("id") ?? "";
      const lines = Number(url.searchParams.get("lines") ?? "200") || 200;
      if (!/^%\d+$/.test(id)) return json({ error: "bad pane id" }, 400);
      const d = await opts.collector.detail(id, lines);
      if (!d) return json({ error: "pane not found" }, 404);
      return json(d);
    }
    const asset = STATIC[url.pathname];
    if (asset) {
      const file = Bun.file(join(PUBLIC_DIR, asset.file));
      return respond(method === "HEAD" ? null : file, 200, { "Content-Type": asset.type });
    }
    const icon = iconBody(url.pathname);
    if (icon) {
      return respond(method === "HEAD" ? null : icon.body, 200, {
        "Content-Type": icon.type,
        "Cache-Control": "private, max-age=86400",
      });
    }
    const vendor = VENDOR[url.pathname];
    if (vendor && existsSync(vendor.file)) {
      return respond(method === "HEAD" ? null : Bun.file(vendor.file), 200, {
        "Content-Type": vendor.type,
        "Cache-Control": "private, max-age=86400",
      });
    }
    return respond("not found\n", 404);
  };
}

/**
 * Optional project list (slug, name, repo path), so groups show a project
 * name and the git rule of the Finished tab knows the repo. A missing file
 * means no projects, and every session still shows.
 */
function defaultRegistryPath(): string {
  return process.env.FLEET_REGISTRY || join(configDir(), "projects.json");
}

/**
 * Optional groups folder. Each subfolder is one group: its name is a tmux
 * session prefix, and it may hold a runs.md table. A missing folder means no
 * groups, and every session shows in one list.
 */
function defaultGroupsDir(): string {
  return process.env.FLEET_GROUPS_DIR || process.env.FLEET_CONDUCTOR_DIR || join(configDir(), "groups");
}

if (import.meta.main) {
  // Settings from <config dir>/env fill in what the environment does not set.
  const envFile = applyEnvFile(process.env);
  if (process.argv.includes("--print-config")) {
    for (const line of describeSettings(process.env, envFile)) console.log(line);
    process.exit(0);
  }
  const port = Number(process.env.PORT ?? "4747");
  const allowedHosts = loadAllowedHosts();
  const store = new ConductorStore(defaultGroupsDir(), defaultRegistryPath());
  const dir = stateDir();
  const claudeBin = [process.env.FLEET_CLAUDE_BIN, join(homedir(), ".local", "bin", "claude"), "/opt/homebrew/bin/claude", "/usr/local/bin/claude"].find(
    (p) => p && existsSync(p),
  ) ?? null;
  const collector = new Collector({
    store,
    merges: new MergeCache(),
    hooks: new HookReader(join(dir, "status")),
    agents: process.env.FLEET_AGENTS === "0" ? null : new AgentsLayer(claudeBin),
  });
  const hub = new Hub(collector, Number(process.env.FLEET_TICK_MS ?? "2000") || 2000);
  // Usage panel: reads ~/.claude/projects only, and only when a page asks.
  const usage =
    process.env.FLEET_USAGE === "0"
      ? undefined
      : new UsageService({
          scanner: new UsageScanner({ root: process.env.FLEET_CLAUDE_PROJECTS || join(homedir(), ".claude", "projects") }),
          registry: () => store.registry(),
          live: async () => {
            await collector.snapshot();
            return collector.liveClaude();
          },
          weekAnchor: parseWeekAnchor(process.env.FLEET_USAGE_WEEK_RESET),
          refreshMs: Number(process.env.FLEET_USAGE_REFRESH_MS ?? "45000") || 45000,
        });
  // Ports tab: lsof and ps only when a page asks, cached for a few seconds.
  const ports =
    process.env.FLEET_PORTS === "0"
      ? undefined
      : new PortsService(
          defaultPortsDeps(
            async () => (await collector.listPanes()).panes,
            () => {
              store.refresh();
              return { rows: indexRowsBySession(store.allRows()), slugs: store.allSlugs(), registry: store.registry() };
            },
          ),
          Math.max(2000, Number(process.env.FLEET_PORTS_CACHE_MS ?? "5000") || 5000),
        );
  let server: ReturnType<typeof Bun.serve> | null = null;
  // Remote access is off unless asked for, so a stray allowed-hosts file or
  // tunnel can never expose the panes without the key.
  const remoteOn = process.argv.includes("--remote") || process.env.FLEET_REMOTE === "1";
  const remoteKey = remoteOn ? loadOrCreateRemoteKey(dir) : null;
  const info = (): SetupInfo => {
    store.refresh();
    return { configured: envFile.found, groups: store.allSlugs().length, projects: store.registry().size };
  };
  const handler = createHandler({ port, remoteKey, allowedHosts, collector, hub, usage, ports, info, keepOpen: (req) => server?.timeout(req, 0) });
  server = Bun.serve({
    hostname: BIND_HOST, // loopback only, never the wildcard address
    port,
    fetch: handler,
  });
  const shutdown = () => {
    hub.closeAll();
    server?.stop(true);
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  console.log(`tmux fleet viewer on http://${BIND_HOST}:${server.port} (read-only)`);
  console.log(envFile.found ? `Settings from ${envFile.file} (${envFile.applied.length} applied)` : "No env file: using defaults. Run bun run setup to change them.");
  for (const s of envFile.skipped) console.log(`env file line ${s.line} skipped: ${s.reason}`);
  if (remoteKey) {
    console.log("WARNING: remote access is ON. Requests that are not plain loopback need the access key.");
    console.log(`The key is in ${join(dir, "remote-key")}. Run scripts/print-url.sh for the links.`);
    for (const h of allowedHosts) console.log(`Remote host allowed: https://${h}`);
  } else if (allowedHosts.length > 0) {
    console.log(`Remote access is off, so ${allowedHosts.length} allowed host(s) are ignored. Start with --remote to use them.`);
  }
}
