/* Field Atlas Service Worker
 * フィールドアトラス用 Service Worker（アプリ本体＋地理院タイルの高速オフライン配信）
 */

const SHELL_CACHE = "field-atlas-shell-v50";
const TILE_CACHE = "field-atlas-gsi-tiles-v1";

const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./vendor/leaflet.css",
  "./vendor/leaflet.js",
  "./css/app.css",
  "./js/db.js",
  "./js/gpx.js",
  "./js/library.js",
  "./js/tiles.js",
  "./js/app.js",
  "./assets/icon-192.png",
  "./assets/icon-512.png",
  "./assets/apple-touch-icon.png",
  "./assets/shima_enaga.svg",
];

let _shellCacheP = null;
let _tileCacheP = null;

function getShellCache() {
  if (!_shellCacheP) _shellCacheP = caches.open(SHELL_CACHE);
  return _shellCacheP;
}

function getTileCache() {
  if (!_tileCacheP) _tileCacheP = caches.open(TILE_CACHE);
  return _tileCacheP;
}

function fetchWithTimeout(req, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(req, { signal: controller.signal }).finally(() => clearTimeout(timer));
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    getShellCache()
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith("field-atlas-shell-") && k !== SHELL_CACHE)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);

  // GSI map tiles: fast O(1) URL lookup first, fallback to ignoreVary for legacy entries,
  // and instant 504 when offline so uncached edge tiles never stall the connection pool.
  // 地理院タイル：高速 URL 一致を先に引き、オフライン時の未キャッシュは即 504 返却して詰まりを防止
  if (url.hostname === "cyberjapandata.gsi.go.jp") {
    event.respondWith(
      getTileCache().then(async (cache) => {
        const fastHit = await cache.match(req.url);
        if (fastHit) return fastHit;

        const legacyHit = await cache.match(req, { ignoreVary: true });
        if (legacyHit) return legacyHit;

        if (self.navigator && self.navigator.onLine === false) {
          return new Response("", { status: 504, statusText: "Offline" });
        }

        try {
          const res = await fetchWithTimeout(req, 4000);
          if (res && res.ok) {
            const clone = res.clone();
            clone.blob().then((blob) => {
              const clean = new Response(blob, {
                status: 200,
                headers: { "Content-Type": res.headers.get("Content-Type") || "image/png" },
              });
              cache.put(req.url, clean).catch(() => {});
            }).catch(() => {});
          } else if (res && res.type === "opaque") {
            cache.put(req.url, res.clone()).catch(() => {});
          }
          return res;
        } catch {
          return new Response("", { status: 504, statusText: "Offline" });
        }
      })
    );
    return;
  }

  // Same-origin app shell:
  // - Navigation (HTML): instant cache when offline; 1.2s network-first when online
  // - Static assets: Stale-While-Revalidate (0ms from cache)
  if (url.origin === self.location.origin) {
    if (req.mode === "navigate") {
      event.respondWith(
        getShellCache().then(async (cache) => {
          if (self.navigator && self.navigator.onLine === false) {
            return (await cache.match(req, { ignoreSearch: true })) || (await cache.match("./index.html"));
          }
          try {
            const res = await fetchWithTimeout(req, 1200);
            if (res && res.ok) {
              cache.put(req, res.clone()).catch(() => {});
            }
            return res;
          } catch {
            return (await cache.match(req, { ignoreSearch: true })) || (await cache.match("./index.html"));
          }
        })
      );
      return;
    }

    event.respondWith(
      getShellCache().then(async (cache) => {
        const cached = await cache.match(req, { ignoreSearch: true });
        if (cached && self.navigator && self.navigator.onLine === false) {
          return cached;
        }
        const netPromise = fetchWithTimeout(req, 3000)
          .then((res) => {
            if (res && res.ok) {
              cache.put(req, res.clone()).catch(() => {});
            }
            return res;
          })
          .catch(() => null);

        if (cached) {
          event.waitUntil(netPromise);
          return cached;
        }
        const netRes = await netPromise;
        return netRes || new Response("", { status: 503, statusText: "Offline" });
      })
    );
  }
});
