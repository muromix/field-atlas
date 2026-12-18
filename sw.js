/* Field Atlas Service Worker
 * フィールドアトラス用 Service Worker（アプリ本体＋地理院タイルの高速オフライン配信）
 */

const SHELL_CACHE = "field-atlas-shell-v16";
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

function fetchWithTimeout(req, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(req, { signal: controller.signal }).finally(() => clearTimeout(timer));
}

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

  // GSI map tiles: always match with ignoreVary:true (CloudFront returns Vary: Origin)
  // 地理院タイル：Vary: Origin の不一致による欠けを防ぐため ignoreVary: true で検索
  if (url.hostname === "cyberjapandata.gsi.go.jp") {
    event.respondWith(
      caches.open(TILE_CACHE).then(async (cache) => {
        const hit = await cache.match(req, { ignoreVary: true });
        if (hit) return hit;

        try {
          const res = await fetchWithTimeout(req, 5000);
          if (res && (res.ok || res.type === "opaque")) {
            cache.put(req, res.clone()).catch(() => {});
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
  // - Navigation (HTML): network-first with 1.5s timeout so offline transitions never hang
  // - Static assets (JS/CSS/icons): cache-first + background refresh (Stale-While-Revalidate)
  // 同一オリジン：HTML は 1.5 秒上限のネットワーク優先、静的資産は即時キャッシュ返却＋裏更新
  if (url.origin === self.location.origin) {
    if (req.mode === "navigate") {
      event.respondWith(
        fetchWithTimeout(req, 1500)
          .then((res) => {
            if (res && res.ok) {
              const copy = res.clone();
              caches.open(SHELL_CACHE).then((cache) => cache.put(req, copy));
            }
            return res;
          })
          .catch(() =>
            caches.match(req, { ignoreSearch: true }).then((cached) => cached || caches.match("./index.html"))
          )
      );
      return;
    }

    event.respondWith(
      caches.open(SHELL_CACHE).then(async (cache) => {
        const cached = await cache.match(req, { ignoreSearch: true });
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
