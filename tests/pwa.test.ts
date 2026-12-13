// Installable app (PWA): the manifest, the icons, the offline page and the
// service worker. The service worker must never answer /api/ requests and must
// never store a response at run time.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { createHandler } from "../src/server.ts";
import { ICON_ROUTES, ICON_VERSION, iconPixels, iconPng, iconSvg } from "../src/icon.ts";

const ROOT = join(import.meta.dir, "..");
const PORT = 4798;
const TUNNEL = "pwa-test.trycloudflare.com";
const collector = { snapshot: async () => ({}) as never, detail: async () => null };
const handle = createHandler({ port: PORT, remoteKey: "k".repeat(43), allowedHosts: [TUNNEL], collector });

function get(path: string, host = `127.0.0.1:${PORT}`, headers: Record<string, string> = {}) {
  const scheme = host === TUNNEL ? "https" : "http";
  return handle(new Request(`${scheme}://${host}${path}`, { headers: { host, ...headers } }));
}

function pngInfo(buf: Uint8Array): { w: number; h: number; colorType: number; pixels: Uint8Array } {
  expect([...buf.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let o = 8;
  let w = 0, h = 0, colorType = -1;
  const idat: Uint8Array[] = [];
  while (o < buf.length) {
    const len = v.getUint32(o);
    const type = new TextDecoder().decode(buf.subarray(o + 4, o + 8));
    const data = buf.subarray(o + 8, o + 8 + len);
    if (type === "IHDR") {
      w = new DataView(data.buffer, data.byteOffset).getUint32(0);
      h = new DataView(data.buffer, data.byteOffset).getUint32(4);
      colorType = data[9]!;
    }
    if (type === "IDAT") idat.push(data);
    o += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  expect(raw.length).toBe(h * (w * 4 + 1));
  const pixels = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) pixels.set(raw.subarray(y * (w * 4 + 1) + 1, (y + 1) * (w * 4 + 1)), y * w * 4);
  return { w, h, colorType, pixels };
}
const alphaAt = (p: { w: number; pixels: Uint8Array }, x: number, y: number) => p.pixels[(y * p.w + x) * 4 + 3]!;

describe("manifest", () => {
  test("is served as application/manifest+json and is valid", async () => {
    const res = await get("/manifest.webmanifest");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toStartWith("application/manifest+json");
    const m = await res.json();
    expect(m.name).toBeString();
    expect(m.short_name.length).toBeLessThanOrEqual(12);
    expect(m.start_url).toBe("/");
    expect(m.scope).toBe("/");
    expect(m.id).toBe("/");
    expect(m.display).toBe("standalone");
    expect(m.theme_color).toMatch(/^#[0-9a-f]{6}$/);
    expect(m.background_color).toMatch(/^#[0-9a-f]{6}$/);
    const png = m.icons.filter((i: { type: string }) => i.type === "image/png");
    const has = (size: string, purpose: string) => png.some((i: { sizes: string; purpose: string }) => i.sizes === size && i.purpose === purpose);
    expect(has("192x192", "any")).toBe(true);
    expect(has("512x512", "any")).toBe(true);
    expect(has("192x192", "maskable")).toBe(true);
    expect(has("512x512", "maskable")).toBe(true);
  });
  test("every icon in it is served at its stated size", async () => {
    const m = JSON.parse(readFileSync(join(ROOT, "public", "manifest.webmanifest"), "utf8"));
    for (const icon of m.icons) {
      const res = await get(icon.src);
      expect({ src: icon.src, status: res.status }).toEqual({ src: icon.src, status: 200 });
      expect(res.headers.get("content-type")).toStartWith(icon.type);
      if (icon.type !== "image/png") continue;
      const p = pngInfo(new Uint8Array(await res.arrayBuffer()));
      expect(`${p.w}x${p.h}`).toBe(icon.sizes);
      expect(p.colorType).toBe(6);
    }
  });
  test("is served over the tunnel host too", async () => {
    expect((await get("/manifest.webmanifest", TUNNEL)).status).toBe(200);
    expect((await get("/sw.js", TUNNEL)).status).toBe(200);
  });
  test("the page links the manifest, the icons and the theme color", () => {
    const html = readFileSync(join(ROOT, "public", "index.html"), "utf8");
    expect(html).toContain(`<link rel="manifest" href="/manifest.webmanifest?v=${ICON_VERSION}">`);
    expect(html).toContain(`<link rel="apple-touch-icon" href="/apple-touch-icon.png?v=${ICON_VERSION}">`);
    expect(html).toContain('<meta name="theme-color" content="#0f1115">');
    expect(html).toContain(`href="/favicon.svg?v=${ICON_VERSION}"`);
  });
  test("the CSP allows the manifest and the worker from this origin only", async () => {
    const csp = (await get("/")).headers.get("content-security-policy") ?? "";
    expect(csp).toContain("manifest-src 'self'");
    expect(csp).toContain("worker-src 'self'");
    expect(csp).toContain("default-src 'none'");
  });
});

describe("icons", () => {
  test("apple-touch-icon is a 180 px opaque square", async () => {
    const res = await get("/apple-touch-icon.png");
    expect(res.headers.get("content-type")).toBe("image/png");
    const p = pngInfo(new Uint8Array(await res.arrayBuffer()));
    expect([p.w, p.h]).toEqual([180, 180]);
    expect(alphaAt(p, 0, 0)).toBe(255);
  });
  test("maskable icons fill the square, the plain icons have round corners", () => {
    const mask = pngInfo(iconPng(192, "maskable"));
    expect(alphaAt(mask, 0, 0)).toBe(255);
    expect(alphaAt(mask, 191, 191)).toBe(255);
    const any = pngInfo(iconPng(192, "any"));
    expect(alphaAt(any, 0, 0)).toBe(0);
    expect(alphaAt(any, 96, 96)).toBe(255);
  });
  test("the drawn pixels match the PNG", () => {
    expect(pngInfo(iconPng(48, "any")).pixels).toEqual(iconPixels(48, "any"));
  });
  test("favicon.svg is an SVG", async () => {
    const res = await get("/favicon.svg");
    expect(res.headers.get("content-type")).toStartWith("image/svg+xml");
    expect(await res.text()).toStartWith("<svg ");
    expect(iconSvg("maskable")).toContain('viewBox="0 0 1024 1024"');
  });
  test("every icon route answers HEAD with no body", async () => {
    for (const path of Object.keys(ICON_ROUTES)) {
      const res = await handle(new Request(`http://127.0.0.1:${PORT}${path}`, { method: "HEAD", headers: { host: `127.0.0.1:${PORT}` } }));
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("");
    }
  });
  test("bad sizes are refused", () => {
    expect(() => iconPixels(0)).toThrow();
    expect(() => iconPixels(4096)).toThrow();
  });
});

describe("icon version", () => {
  test("every icon and manifest link carries the same ?v=, and the worker cache name matches", () => {
    const v = `?v=${ICON_VERSION}`;
    const files = ["public/index.html", "public/offline.html", "public/manifest.webmanifest", "public/sw.js"].map((f) => [f, readFileSync(join(ROOT, f), "utf8")] as const);
    for (const [f, text] of files) {
      const refs = [...text.matchAll(/["'](\/(?:icons\/[^"'?]+|favicon\.svg|apple-touch-icon\.png|manifest\.webmanifest)(\?v=\d+)?)["']/g)];
      expect({ f, refs: refs.length > 0 }).toEqual({ f, refs: true });
      for (const m of refs) expect({ f, ref: m[1] }).toEqual({ f, ref: m[1]!.replace(/\?v=\d+$/, "") + v });
    }
    expect(files.find(([f]) => f.endsWith("sw.js"))![1]).toContain(`const CACHE = "fleet-shell-v${ICON_VERSION}";`);
  });
  test("a versioned icon URL is served like the plain one", async () => {
    const res = await get(`/icons/icon-192.png?v=${ICON_VERSION}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
  });
  test("the favicon art is the bold edge to edge tile", () => {
    const fav = pngInfo(iconPng(32, "favicon"));
    expect(alphaAt(fav, 16, 1)).toBe(255); // no margin
    expect(alphaAt(fav, 0, 0)).toBeLessThan(255); // rounded corner
  });
});

describe("service worker route and offline page", () => {
  test("sw.js is JavaScript, at the root scope, never cached by HTTP", async () => {
    const res = await get("/sw.js", `127.0.0.1:${PORT}`, { "service-worker": "script", "sec-fetch-site": "same-origin", "sec-fetch-dest": "serviceworker" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toStartWith("text/javascript");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
  test("offline.html is HTML and needs no script", async () => {
    const res = await get("/offline.html");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toStartWith("text/html");
    const html = await res.text();
    expect(html).not.toContain("<script");
    expect(html).toContain('href="/"');
  });
  test("the page registers the worker only where it can", () => {
    const js = readFileSync(join(ROOT, "public", "app.js"), "utf8");
    expect(js).toContain('"serviceWorker" in navigator');
    expect(js).toContain('navigator.serviceWorker.register("/sw.js"');
  });
});

// Runs public/sw.js against a fake service worker scope.
function loadWorker(network: (req: Request) => Promise<Response>) {
  const handlers: Record<string, (e: unknown) => void> = {};
  const store = new Map<string, Response>();
  const calls = { put: 0, addAll: [] as string[][], fetched: [] as string[], deleted: [] as string[] };
  const cache = {
    addAll: async (urls: string[]) => {
      calls.addAll.push(urls);
      for (const u of urls) store.set(u, new Response(`cached ${u}`, { status: 200 }));
    },
    put: async () => {
      calls.put++;
    },
  };
  const caches = {
    open: async () => cache,
    keys: async () => [`fleet-shell-v${ICON_VERSION}`, "fleet-shell-v1"],
    delete: async (k: string) => {
      calls.deleted.push(k);
      return true;
    },
    match: async (u: string) => store.get(u)?.clone(),
  };
  const self = {
    location: { origin: "http://127.0.0.1:4747" },
    addEventListener: (type: string, fn: (e: unknown) => void) => (handlers[type] = fn),
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  };
  const fetchFn = async (req: Request) => {
    calls.fetched.push(new URL(req.url).pathname);
    return network(req);
  };
  const code = readFileSync(join(ROOT, "public", "sw.js"), "utf8");
  new Function("self", "caches", "fetch", code)(self, caches, fetchFn);

  async function install() {
    let p: Promise<unknown> = Promise.resolve();
    handlers.install!({ waitUntil: (x: Promise<unknown>) => (p = x) });
    await p;
    handlers.activate!({ waitUntil: (x: Promise<unknown>) => (p = x) });
    await p;
  }
  async function dispatch(url: string, init: { mode?: string; method?: string } = {}): Promise<Response | null> {
    let answer: Promise<Response> | null = null;
    const request = { url, method: init.method ?? "GET", mode: init.mode ?? "cors" };
    handlers.fetch!({ request, respondWith: (r: Promise<Response>) => (answer = r) });
    return answer ? await answer : null;
  }
  return { install, dispatch, calls, handlers };
}

describe("service worker behavior", () => {
  const ok = async () => new Response("live", { status: 200 });

  test("install caches only the offline shell, with no /api/ path, and drops older caches", async () => {
    const w = loadWorker(ok);
    await w.install();
    expect(w.calls.deleted).toEqual(["fleet-shell-v1"]);
    expect(w.calls.addAll.length).toBe(1);
    expect(w.calls.addAll[0]).toContain("/offline.html");
    for (const u of w.calls.addAll[0]!) expect(u.startsWith("/api/")).toBe(false);
  });
  for (const path of ["/api/fleet", "/api/stream", "/api/usage", "/api/ports", "/api/pane?id=%251", "/api/other"]) {
    test(`never answers ${path}, even as a page load`, async () => {
      const w = loadWorker(ok);
      await w.install();
      expect(await w.dispatch(`http://127.0.0.1:4747${path}`)).toBeNull();
      expect(await w.dispatch(`http://127.0.0.1:4747${path}`, { mode: "navigate" })).toBeNull();
    });
  }
  test("never answers a POST, a script, a style or another origin", async () => {
    const w = loadWorker(ok);
    await w.install();
    expect(await w.dispatch("http://127.0.0.1:4747/api/fleet", { method: "POST" })).toBeNull();
    expect(await w.dispatch("http://127.0.0.1:4747/", { method: "POST", mode: "navigate" })).toBeNull();
    expect(await w.dispatch("http://127.0.0.1:4747/app.js", { mode: "no-cors" })).toBeNull();
    expect(await w.dispatch("http://127.0.0.1:4747/app.css", { mode: "no-cors" })).toBeNull();
    expect(await w.dispatch("https://example.com/", { mode: "navigate" })).toBeNull();
  });
  test("a page load goes to the network first", async () => {
    const w = loadWorker(ok);
    await w.install();
    const res = await w.dispatch("http://127.0.0.1:4747/", { mode: "navigate" });
    expect(await res!.text()).toBe("live");
    expect(w.calls.fetched).toContain("/");
  });
  test("a failed page load shows the offline page", async () => {
    const w = loadWorker(async () => {
      throw new TypeError("Failed to fetch");
    });
    await w.install();
    const res = await w.dispatch("http://127.0.0.1:4747/", { mode: "navigate" });
    expect(await res!.text()).toBe("cached /offline.html");
  });
  test("a tunnel error (502, 530) shows the offline page, a 404 does not", async () => {
    for (const status of [502, 530]) {
      const w = loadWorker(async () => new Response("down", { status }));
      await w.install();
      expect(await (await w.dispatch("http://127.0.0.1:4747/", { mode: "navigate" }))!.text()).toBe("cached /offline.html");
    }
    const w = loadWorker(async () => new Response("nope", { status: 404 }));
    await w.install();
    expect((await w.dispatch("http://127.0.0.1:4747/x", { mode: "navigate" }))!.status).toBe(404);
  });
  test("never stores a response at run time", async () => {
    const w = loadWorker(ok);
    await w.install();
    for (const p of ["/", "/api/fleet", "/api/stream", "/app.js"]) await w.dispatch(`http://127.0.0.1:4747${p}`, { mode: "navigate" });
    expect(w.calls.put).toBe(0);
    const code = readFileSync(join(ROOT, "public", "sw.js"), "utf8").replace(/^\s*\/\/.*$/gm, "");
    expect(/\.put\s*\(/.test(code)).toBe(false);
  });
});
