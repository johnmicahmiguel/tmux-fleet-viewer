// Service worker for the installed app (PWA). It keeps one thing offline: a
// small "the viewer is not running" page, shown when a page load fails.
// Everything else goes to the network untouched. It never stores a response
// at run time, and it never handles /api/ requests (the fleet, the live
// stream, usage, ports), so live data can never come from a cache.
"use strict";

// Bump with ICON_VERSION in src/icon.ts: a new name drops the old cache on activate.
const CACHE = "fleet-shell-v2";
const OFFLINE_URL = "/offline.html";
const SHELL = [OFFLINE_URL, "/favicon.svg?v=2", "/icons/icon-192.png?v=2"];
// Statuses that a tunnel or proxy gives when the viewer behind it is down.
const DOWN = new Set([502, 503, 504, 521, 522, 523, 530]);

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

async function offlinePage() {
  const hit = await caches.match(OFFLINE_URL);
  return hit || new Response("The tmux fleet viewer is not running.", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return; // live data: always the network, never a cache
  if (req.mode !== "navigate") return; // scripts, styles, icons: the browser as usual
  event.respondWith(
    fetch(req)
      .then((res) => (DOWN.has(res.status) ? offlinePage() : res))
      .catch(() => offlinePage()),
  );
});
