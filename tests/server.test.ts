import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BIND_HOST, createHandler } from "../src/server.ts";
import { loadAllowedHosts, loadOrCreateRemoteKey, parseAllowedHosts } from "../src/state.ts";
import { statSync } from "node:fs";

const PORT = 4799;
const TUNNEL = "abc-def.trycloudflare.com";
const snap = { at: 1, tmuxRunning: true, error: null, groups: [], sessionCount: 0 };
const collector = {
  snapshot: async () => snap as never,
  detail: async (id: string) => (id === "%1" ? { html: "x", text: "x" } : null),
};
const KEY = "k".repeat(43);
const handle = createHandler({ port: PORT, remoteKey: KEY, allowedHosts: [TUNNEL], collector });
const base = `http://127.0.0.1:${PORT}`;

function req(path: string, init: RequestInit & { headers?: Record<string, string> } = {}) {
  const headers = { host: `127.0.0.1:${PORT}`, ...(init.headers ?? {}) };
  return handle(new Request(base + path, { ...init, headers }));
}

describe("request guard", () => {
  test("valid request gets the fleet", async () => {
    const res = await req("/api/fleet");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(snap);
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
  });
  test("localhost host is fine", async () => {
    expect((await req("/api/fleet", { headers: { host: `localhost:${PORT}` } })).status).toBe(200);
  });
  for (const m of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    test(`${m} is refused with 405`, async () => {
      const res = await req("/api/fleet", { method: m });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, HEAD");
    });
  }
  test("HEAD is allowed", async () => {
    expect((await req("/app.js", { method: "HEAD" })).status).toBe(200);
  });
  test("bad Host (DNS rebinding) is refused", async () => {
    expect((await req("/api/fleet", { headers: { host: `evil.example:${PORT}` } })).status).toBe(403);
    expect((await req("/api/fleet", { headers: { host: "127.0.0.1:1" } })).status).toBe(403);
  });
  test("foreign Origin is refused", async () => {
    expect((await req("/api/fleet", { headers: { origin: "http://evil.example" } })).status).toBe(403);
    expect((await req("/api/fleet", { headers: { origin: `http://127.0.0.1:${PORT}` } })).status).toBe(200);
  });
  test("cross-site fetch metadata is refused", async () => {
    expect((await req("/api/fleet", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await req("/api/fleet", { headers: { "sec-fetch-site": "same-site" } })).status).toBe(403);
  });
  test("no token, no cookie: the page and the API open straight away", async () => {
    const page = await req("/");
    expect(page.status).toBe(200);
    expect(page.headers.get("set-cookie")).toBeNull();
    expect((await req("/api/fleet")).status).toBe(200);
    // An old token URL is just the page.
    expect((await req("/?token=whatever")).status).toBe(200);
  });
  test("a top-level page open from another site or app works", async () => {
    const nav = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
    expect((await req("/", { headers: nav })).status).toBe(200);
    // But not in a frame, and not as a script or fetch.
    expect((await req("/", { headers: { ...nav, "sec-fetch-dest": "iframe" } })).status).toBe(403);
    expect((await req("/api/fleet", { headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "script" } })).status).toBe(403);
  });
  test("pane route checks the id", async () => {
    expect((await req("/api/pane?id=%251")).status).toBe(200);
    expect((await req("/api/pane?id=%252")).status).toBe(404);
    expect((await req("/api/pane?id=abc")).status).toBe(400);
  });
  test("unknown path is 404", async () => {
    expect((await req("/../etc/passwd")).status).toBe(404);
  });
});

describe("info route", () => {
  test("answers the setup facts, or a not-configured default", async () => {
    const withInfo = createHandler({ port: PORT, collector, info: () => ({ configured: true, groups: 3, projects: 2 }) });
    const res = await withInfo(new Request(`${base}/api/info`, { headers: { host: `127.0.0.1:${PORT}` } }));
    expect(await res.json()).toEqual({ configured: true, groups: 3, projects: 2 });
    expect(await (await req("/api/info")).json()).toEqual({ configured: false, groups: 0, projects: 0 });
  });
  test("needs the key over a tunnel like every data route", async () => {
    expect((await req("/api/info", { headers: { host: TUNNEL } })).status).toBe(401);
  });
});

describe("usage route", () => {
  const report = { at: 1, window: { active: false } };
  const withUsage = createHandler({ port: PORT, collector, usage: { report: async () => report as never } });
  const r = (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
    withUsage(new Request(base + path, { ...init, headers: { host: `127.0.0.1:${PORT}`, ...(init.headers ?? {}) } }));
  test("answers GET with the report", async () => {
    const res = await r("/api/usage");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(report);
  });
  test("is read-only and keeps the host and origin checks", async () => {
    expect((await r("/api/usage", { method: "POST" })).status).toBe(405);
    expect((await r("/api/usage", { headers: { host: "evil.example" } })).status).toBe(403);
    expect((await r("/api/usage", { headers: { origin: "http://evil.example" } })).status).toBe(403);
    expect((await r("/api/usage", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
  });
  test("is 404 when off and 500 when the scan fails", async () => {
    expect((await req("/api/usage")).status).toBe(404);
    const failing = createHandler({ port: PORT, collector, usage: { report: async () => Promise.reject(new Error("x")) } });
    expect((await failing(new Request(`${base}/api/usage`, { headers: { host: `127.0.0.1:${PORT}` } }))).status).toBe(500);
  });
});

describe("ports route", () => {
  const report = { at: 1, ok: true, error: null, source: "netstat" as const, scanMs: 3, total: 0, groups: [] };
  const withPorts = createHandler({ port: PORT, collector, ports: { report: async () => report } });
  const r = (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
    withPorts(new Request(base + path, { ...init, headers: { host: `127.0.0.1:${PORT}`, ...(init.headers ?? {}) } }));
  test("answers GET with the report", async () => {
    const res = await r("/api/ports");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(report);
  });
  test("is read-only and keeps the host and origin checks", async () => {
    expect((await r("/api/ports", { method: "POST" })).status).toBe(405);
    expect((await r("/api/ports", { method: "DELETE" })).status).toBe(405);
    expect((await r("/api/ports", { headers: { host: "evil.example" } })).status).toBe(403);
    expect((await r("/api/ports", { headers: { origin: "http://evil.example" } })).status).toBe(403);
    expect((await r("/api/ports", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
  });
  test("is 404 when off and 500 when the scan fails", async () => {
    expect((await req("/api/ports")).status).toBe(404);
    const failing = createHandler({ port: PORT, collector, ports: { report: async () => Promise.reject(new Error("x")) } });
    expect((await failing(new Request(`${base}/api/ports`, { headers: { host: `127.0.0.1:${PORT}` } }))).status).toBe(500);
  });
});

describe("remote access", () => {
  const auth = { authorization: `Bearer ${KEY}` };
  test("the configured tunnel host is allowed with the key, with its https origin", async () => {
    expect((await req("/", { headers: { host: TUNNEL, ...auth } })).status).toBe(200);
    expect((await req("/api/fleet", { headers: { host: TUNNEL, origin: `https://${TUNNEL}`, ...auth } })).status).toBe(200);
  });
  test("an http origin, another tunnel host or a host with a port is refused", async () => {
    expect((await req("/api/fleet", { headers: { host: TUNNEL, origin: `http://${TUNNEL}`, ...auth } })).status).toBe(403);
    expect((await req("/", { headers: { host: "other.trycloudflare.com", ...auth } })).status).toBe(403);
    expect((await req("/", { headers: { host: `${TUNNEL}:8080`, ...auth } })).status).toBe(403);
    expect((await req("/", { headers: { host: `x.${TUNNEL}`, ...auth } })).status).toBe(403);
  });
  test("a tunnel request without the key gets no data", async () => {
    for (const path of ["/", "/app.js", "/api/fleet", "/api/stream", "/api/pane?id=%251", "/api/usage", "/api/ports"]) {
      const res = await req(path, { headers: { host: TUNNEL } });
      expect({ path, status: res.status }).toEqual({ path, status: 401 });
    }
    expect((await req("/api/fleet", { headers: { host: TUNNEL, authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await req("/api/fleet", { headers: { host: TUNNEL, cookie: "fleet_key=wrong" } })).status).toBe(401);
  });
  test("a loopback Host with a proxy header still needs the key", async () => {
    for (const h of ["cf-connecting-ip", "x-forwarded-for", "cf-ray", "forwarded"]) {
      expect((await req("/api/fleet", { headers: { [h]: "203.0.113.5" } })).status).toBe(401);
      expect((await req("/api/fleet", { headers: { [h]: "203.0.113.5", ...auth } })).status).toBe(200);
    }
  });
  test("the key link sets an HttpOnly cookie, drops the key from the URL, and the cookie works", async () => {
    const res = await req(`/?key=${KEY}`, { headers: { host: TUNNEL } });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/");
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toContain(`fleet_key=${KEY}`);
    for (const flag of ["HttpOnly", "SameSite=Strict", "Secure", "Path=/"]) expect(cookie).toContain(flag);
    const c = { host: TUNNEL, cookie: `other=1; fleet_key=${KEY}` };
    expect((await req("/", { headers: c })).status).toBe(200);
    expect((await req("/api/fleet", { headers: c })).status).toBe(200);
    expect((await req("/?key=wrong", { headers: { host: TUNNEL } })).status).toBe(401);
  });
  test("the manifest, icons and service worker load without the key (they hold no fleet data)", async () => {
    for (const path of ["/manifest.webmanifest", "/favicon.svg", "/sw.js", "/offline.html", "/icons/icon-192.png"]) {
      expect({ path, status: (await req(path, { headers: { host: TUNNEL } })).status }).toEqual({ path, status: 200 });
    }
  });
  test("plain loopback needs no key, even with remote access on", async () => {
    expect((await req("/api/fleet")).status).toBe(200);
    expect((await req("/")).status).toBe(200);
  });
  test("by default remote access is off: only loopback works, even with allowed hosts", async () => {
    const plain = createHandler({ port: PORT, allowedHosts: [TUNNEL], collector });
    const r = (headers: Record<string, string>) => plain(new Request(`${base}/api/fleet`, { headers }));
    expect((await r({ host: `127.0.0.1:${PORT}` })).status).toBe(200);
    expect((await r({ host: TUNNEL, authorization: `Bearer ${KEY}` })).status).toBe(403);
    expect((await r({ host: `192.168.1.10:${PORT}` })).status).toBe(403);
    expect((await r({ host: `127.0.0.1:${PORT}`, "cf-connecting-ip": "203.0.113.5" })).status).toBe(403);
  });
});

describe("remote access key file", () => {
  test("is made once with mode 0600 and then reused", () => {
    const dir = mkdtempSync(join(tmpdir(), "fv-key-"));
    try {
      const a = loadOrCreateRemoteKey(dir);
      expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(statSync(join(dir, "remote-key")).mode & 0o777).toBe(0o600);
      expect(loadOrCreateRemoteKey(dir)).toBe(a);
      writeFileSync(join(dir, "remote-key"), "short\n");
      const b = loadOrCreateRemoteKey(dir);
      expect(b).not.toBe(a);
      expect(b).toMatch(/^[A-Za-z0-9_-]{43}$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("allowed hosts config", () => {
  test("parses exact hosts and drops bad ones", () => {
    expect(parseAllowedHosts("# tunnel\nABC-def.trycloudflare.com\n\nfoo.example, bar.example\n")).toEqual([
      "abc-def.trycloudflare.com",
      "foo.example",
      "bar.example",
    ]);
    expect(parseAllowedHosts("*.trycloudflare.com host:443 https://x.example -bad.example a..b")).toEqual([]);
    expect(parseAllowedHosts("")).toEqual([]);
  });
  test("reads the env var and the allowed-hosts file", () => {
    const dir = mkdtempSync(join(tmpdir(), "fv-hosts-"));
    const before = process.env.FLEET_VIEWER_ALLOWED_HOSTS;
    try {
      delete process.env.FLEET_VIEWER_ALLOWED_HOSTS;
      expect(loadAllowedHosts(dir)).toEqual([]);
      writeFileSync(join(dir, "allowed-hosts"), "file.example\n");
      process.env.FLEET_VIEWER_ALLOWED_HOSTS = "env.example";
      expect(loadAllowedHosts(dir)).toEqual(["env.example", "file.example"]);
    } finally {
      if (before === undefined) delete process.env.FLEET_VIEWER_ALLOWED_HOSTS;
      else process.env.FLEET_VIEWER_ALLOWED_HOSTS = before;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("bind", () => {
  test("binds to loopback only", () => {
    expect(BIND_HOST).toBe("127.0.0.1");
  });
  const server = Bun.serve({ hostname: BIND_HOST, port: 0, fetch: () => new Response("ok") });
  afterAll(() => server.stop(true));
  test("a real listener on 127.0.0.1 answers", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/`);
    expect(await res.text()).toBe("ok");
  });
});
