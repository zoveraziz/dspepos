// ডিজিটাল সার্ভিস পয়েন্ট DSP ePOS Service Worker
const CACHE_VERSION = "dsp-epos-v2.10.0";
const PRECACHE_ASSETS = [
  "/",
  "/?source=pwa",
  "/manifest.json",
  "/dsp-logo-mark.png",
  "/dsp-logo-full.png",
  "/favicon.png",
  "/icon-192.png",
  "/icon-512.png",
  "/sqlite/sqlite3.wasm",
  "/sqlite/sqlite3-opfs-async-proxy.js"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION).then((cache) => {
      // add() one-by-one (not addAll) so one missing/renamed asset in a future
      // build can't abort precaching of everything else.
      return Promise.all(PRECACHE_ASSETS.map((asset) => cache.add(asset).catch(() => {})));
    })
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_VERSION) {
            return caches.delete(key);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // In local development, BYPASS cache so edits take effect immediately
  if (url.hostname === "localhost" || url.hostname === "127.0.0.1") {
    return;
  }

  // Skip Google Script API / Sheets sync requests and our own API routes --
  // these must always hit the network (or fail loudly), never serve stale cached data.
  if (
    url.hostname.includes("script.google.com") ||
    url.hostname.includes("googleapis.com") ||
    url.pathname.startsWith("/api/")
  ) {
    return;
  }

  if (req.method !== "GET") {
    return;
  }

  // The app shell itself (the HTML page). Network-first so an online user always
  // gets the latest build, but on failure (offline) fall back to whatever copy of
  // this page we cached the last time it loaded successfully -- this is the piece
  // that makes "open the app with zero internet" actually work.
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((networkResponse) => {
          const clone = networkResponse.clone();
          caches.open(CACHE_VERSION).then((cache) => cache.put(req, clone));
          return networkResponse;
        })
        .catch(() => caches.match(req).then((cached) => cached || caches.match("/")))
    );
    return;
  }

  // Static build assets, WASM, icons: cache-first (these are hashed/immutable per build).
  if (
    url.pathname.endsWith(".wasm") ||
    url.pathname.startsWith("/_next/static/") ||
    url.pathname.startsWith("/sqlite/") ||
    url.pathname.endsWith(".svg") ||
    url.pathname.endsWith(".png") ||
    url.pathname.endsWith(".ico") ||
    url.pathname === "/manifest.json"
  ) {
    event.respondWith(
      caches.match(req).then((cachedResponse) => {
        if (cachedResponse) return cachedResponse;
        return fetch(req).then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            const clone = networkResponse.clone();
            caches.open(CACHE_VERSION).then((cache) => cache.put(req, clone));
          }
          return networkResponse;
        });
      })
    );
  }
});
