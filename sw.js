/* Field Atlas Service Worker
 * フィールドアトラス用 Service Worker（アプリ本体＋事前キャッシュ済み地理院タイルのオフライン配信）
 */

const SHELL_CACHE = "field-atlas-shell-v12";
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
  "./js/tiles.js",
  "./js/app.js",
  "./assets/icon-192.png",
  "./assets/icon-512.png",
  "./assets/apple-touch-icon.png",
  "./assets/shima_enaga.svg",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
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

  // GSI map tiles: serve from TILE_CACHE if present, otherwise fetch and cache for offline use
  // 地理院タイル：キャッシュにあれば即返却、なければ取得しつつキャッシュへ保存（見た範囲も自動で圏外対応）
  if (url.hostname === "cyberjapandata.gsi.go.jp") {
    event.respondWith(
      caches.open(TILE_CACHE).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res && (res.ok || res.type === "opaque")) {
          cache.put(req, res.clone()).catch(() => {});
        }
        return res;
      })
    );
    return;
  }

  // Same-origin app shell: network-first when online, cache fallback when offline
  // 同一オリジンのアプリ本体：オンライン時は最新版を取得し、圏外時はキャッシュから返却
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() =>
          caches.match(req, { ignoreSearch: true }).then((cached) => {
            if (cached) return cached;
            if (req.mode === "navigate") {
              return caches.match("./index.html");
            }
            return new Response("", { status: 503, statusText: "Offline" });
          })
        )
    );
  }
});
