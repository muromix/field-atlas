/* Field Atlas GSI Tile Layers & Offline Pre-Cache Manager
 * 国土地理院タイル 4種定義・選択範囲の事前キャッシュ（上限管理・古い順削除）
 */

(() => {
  "use strict";

  const TILE_CACHE = "field-atlas-gsi-tiles-v1";
  const MAX_CACHED_TILES = 15000;
  const MAX_BATCH_TILES = 8000;

  const LAYERS = {
    std: {
      key: "std",
      label: "標準地図",
      url: "https://cyberjapandata.gsi.go.jp/xyz/std/{z}/{x}/{y}.png",
      maxZoom: 18,
      maxNativeZoom: 18,
    },
    pale: {
      key: "pale",
      label: "淡色地図",
      url: "https://cyberjapandata.gsi.go.jp/xyz/pale/{z}/{x}/{y}.png",
      maxZoom: 18,
      maxNativeZoom: 18,
    },
    seamlessphoto: {
      key: "seamlessphoto",
      label: "空中写真",
      url: "https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/{z}/{x}/{y}.jpg",
      maxZoom: 18,
      maxNativeZoom: 18,
    },
    hillshademap: {
      key: "hillshademap",
      label: "陰影起伏図",
      url: "https://cyberjapandata.gsi.go.jp/xyz/hillshademap/{z}/{x}/{y}.png",
      maxZoom: 18,
      maxNativeZoom: 16,
    },
  };

  function lonToTileX(lon, z) {
    return Math.floor(((lon + 180) / 360) * Math.pow(2, z));
  }

  function latToTileY(lat, z) {
    const rad = (lat * Math.PI) / 180;
    const n = Math.PI - Math.log(Math.tan(Math.PI / 4 + rad / 2));
    return Math.floor((n / (2 * Math.PI)) * Math.pow(2, z));
  }

  function enumerateTiles(bounds, zMin, zMax, layerKey) {
    const layer = LAYERS[layerKey] || LAYERS.std;
    const effMax = Math.min(zMax, layer.maxNativeZoom);
    const effMin = Math.min(zMin, effMax);
    const urls = [];

    const south = bounds.getSouth();
    const north = bounds.getNorth();
    const west = bounds.getWest();
    const east = bounds.getEast();

    for (let z = effMin; z <= effMax; z++) {
      const maxIdx = Math.pow(2, z) - 1;
      const x1 = Math.max(0, Math.min(maxIdx, lonToTileX(west, z)));
      const x2 = Math.max(0, Math.min(maxIdx, lonToTileX(east, z)));
      const y1 = Math.max(0, Math.min(maxIdx, latToTileY(north, z)));
      const y2 = Math.max(0, Math.min(maxIdx, latToTileY(south, z)));

      for (let x = x1; x <= x2; x++) {
        for (let y = y1; y <= y2; y++) {
          const u = layer.url
            .replace("{z}", String(z))
            .replace("{x}", String(x))
            .replace("{y}", String(y));
          urls.push(u);
        }
      }
    }
    return urls;
  }

  // Same count as enumerateTiles(...).length without building the URLs
  // enumerateTiles と同じ枚数を、URL を作らずに数える
  function countTiles(bounds, zMin, zMax, layerKey) {
    const layer = LAYERS[layerKey] || LAYERS.std;
    const effMax = Math.min(zMax, layer.maxNativeZoom);
    const effMin = Math.min(zMin, effMax);
    let n = 0;
    for (let z = effMin; z <= effMax; z++) {
      const maxIdx = Math.pow(2, z) - 1;
      const clamp = (v) => Math.max(0, Math.min(maxIdx, v));
      const w = clamp(lonToTileX(bounds.getEast(), z)) - clamp(lonToTileX(bounds.getWest(), z)) + 1;
      const h = clamp(latToTileY(bounds.getSouth(), z)) - clamp(latToTileY(bounds.getNorth(), z)) + 1;
      n += w * h;
    }
    return n;
  }

  // Default range: from 2 up to the finest level that still fits in one batch (18 when it fits)
  // 既定の縮尺の範囲：2 から、1 回の上限に収まるいちばん細かい段まで（収まれば 18）
  function autoZoomRange(bounds, layerKey) {
    const zMin = 2;
    for (let zMax = 18; zMax > zMin; zMax--) {
      if (countTiles(bounds, zMin, zMax, layerKey) <= MAX_BATCH_TILES) return { zMin, zMax };
    }
    return { zMin, zMax: zMin };
  }

  async function enforceCap() {
    if (!("caches" in window)) return 0;
    const meta = await window.FieldAtlasDB.listTileMeta();
    if (meta.length <= MAX_CACHED_TILES) return 0;

    meta.sort((a, b) => (a.cachedAt || 0) - (b.cachedAt || 0));
    const excess = meta.length - MAX_CACHED_TILES;
    const toRemove = meta.slice(0, excess);
    const cache = await caches.open(TILE_CACHE);

    for (const item of toRemove) {
      await cache.delete(item.url);
      await window.FieldAtlasDB.deleteTileMeta(item.url);
    }
    return toRemove.length;
  }

  async function precacheArea({ bounds, zMin, zMax, layerKey, onProgress, signal }) {
    if (!("caches" in window)) {
      throw new Error("このブラウザは CacheStorage に未対応です");
    }
    const urls = enumerateTiles(bounds, zMin, zMax, layerKey);
    if (urls.length === 0) {
      throw new Error("対象タイルがありません");
    }
    if (urls.length > MAX_BATCH_TILES) {
      throw new Error(`1回の保存上限（${MAX_BATCH_TILES} 枚）を超えています（現在 ${urls.length} 枚）。範囲を狭くするか縮尺を減らしてください。`);
    }

    const cache = await caches.open(TILE_CACHE);
    let done = 0;
    let saved = 0;
    let skipped = 0;
    let failed = 0;

    // Concurrency = 6 with 1 retry for reliable tile caching / 6 並列＋1 回リトライで取りこぼし防止
    const queue = urls.slice();
    async function fetchTileOnce(url) {
      try {
        return await fetch(url, { mode: "cors", signal });
      } catch (err) {
        if (signal && signal.aborted) throw err;
        return await fetch(url, { mode: "no-cors", signal });
      }
    }

    async function worker() {
      while (queue.length > 0) {
        if (signal && signal.aborted) return;
        const url = queue.shift();
        try {
          const existing = await cache.match(url, { ignoreVary: true });
          if (existing) {
            skipped++;
          } else {
            let resp = null;
            for (let attempt = 0; attempt < 2; attempt++) {
              try {
                resp = await fetchTileOnce(url);
                if (resp && (resp.ok || resp.type === "opaque" || resp.status === 404)) break;
              } catch (err) {
                if (signal && signal.aborted) return;
              }
              if (attempt === 0) {
                await new Promise((r) => setTimeout(r, 250));
              }
            }
            if (resp && resp.ok) {
              // Strip Vary: Origin header so Safari/WebKit hits O(1) fast cache.match(url)
              // Vary: Origin を外して保存し、Safari でのキャッシュ検索を O(1) で高速化
              const blob = await resp.blob();
              const cleanResp = new Response(blob, {
                status: 200,
                headers: { "Content-Type": resp.headers.get("Content-Type") || "image/png" },
              });
              await cache.put(url, cleanResp);
              await window.FieldAtlasDB.putTileMeta({
                url,
                layer: layerKey,
                cachedAt: Date.now(),
              });
              saved++;
            } else if (resp && resp.type === "opaque") {
              await cache.put(url, resp.clone());
              await window.FieldAtlasDB.putTileMeta({
                url,
                layer: layerKey,
                cachedAt: Date.now(),
              });
              saved++;
            } else if (resp && resp.status === 404) {
              skipped++;
            } else {
              failed++;
            }
          }
        } catch {
          failed++;
        }
        done++;
        if (onProgress) onProgress({ done, total: urls.length, saved, skipped, failed });
      }
    }

    const workers = Array.from({ length: 6 }, () => worker());
    await Promise.all(workers);
    const evicted = await enforceCap();
    return { total: urls.length, saved, skipped, failed, evicted };
  }

  async function getCacheStats() {
    if (!("caches" in window)) return { count: 0, cap: MAX_CACHED_TILES };
    const cache = await caches.open(TILE_CACHE);
    const keys = await cache.keys();
    return { count: keys.length, cap: MAX_CACHED_TILES };
  }

  async function clearTileCache() {
    if ("caches" in window) {
      await caches.delete(TILE_CACHE);
    }
    await window.FieldAtlasDB.clearTileMeta();
  }

  function estimateSizeMB(count, layerKey) {
    const kbPerTile = layerKey === "seamlessphoto" ? 35 : 20;
    return ((count * kbPerTile) / 1024).toFixed(1);
  }

  window.FieldAtlasTiles = {
    LAYERS,
    MAX_CACHED_TILES,
    MAX_BATCH_TILES,
    enumerateTiles,
    countTiles,
    autoZoomRange,
    estimateSizeMB,
    precacheArea,
    getCacheStats,
    clearTileCache,
  };
})();
