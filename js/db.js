/* Field Atlas IndexedDB Local Storage Layer
 * 端末内ローカル保存層（pins / tracks / tileMeta / settings — 外部送信なし）
 */

(() => {
  "use strict";

  const DB_NAME = "field_atlas_pwa_v1";
  const DB_VERSION = 1;

  let _dbPromise = null;

  function openDb() {
    if (_dbPromise) return _dbPromise;
    _dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains("pins")) {
          db.createObjectStore("pins", { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains("tracks")) {
          db.createObjectStore("tracks", { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains("tileMeta")) {
          const store = db.createObjectStore("tileMeta", { keyPath: "url" });
          store.createIndex("cachedAt", "cachedAt", { unique: false });
        }
        if (!db.objectStoreNames.contains("settings")) {
          db.createObjectStore("settings", { keyPath: "key" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return _dbPromise;
  }

  async function withStore(storeName, mode, fn) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      let result;
      try {
        result = fn(store);
      } catch (err) {
        reject(err);
        return;
      }
      tx.oncomplete = () => {
        if (result && typeof result === "object" && "result" in result) {
          resolve(result.result);
        } else {
          resolve(result);
        }
      };
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("Transaction aborted"));
    });
  }

  async function getAll(storeName) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async function getOne(storeName, key) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
  }

  async function putOne(storeName, item) {
    return withStore(storeName, "readwrite", (s) => s.put(item));
  }

  async function deleteOne(storeName, key) {
    return withStore(storeName, "readwrite", (s) => s.delete(key));
  }

  async function clearStore(storeName) {
    return withStore(storeName, "readwrite", (s) => s.clear());
  }

  window.FieldAtlasDB = {
    // Pins / ポイント
    listPins: () => getAll("pins"),
    savePin: (pin) => putOne("pins", pin),
    deletePin: (id) => deleteOne("pins", id),
    clearPins: () => clearStore("pins"),

    // Tracks / GPX 軌跡
    listTracks: () => getAll("tracks"),
    saveTrack: (track) => putOne("tracks", track),
    deleteTrack: (id) => deleteOne("tracks", id),

    // Tile cache metadata for LRU/oldest-first eviction / 事前キャッシュ管理
    listTileMeta: () => getAll("tileMeta"),
    putTileMeta: (entry) => putOne("tileMeta", entry),
    deleteTileMeta: (url) => deleteOne("tileMeta", url),
    clearTileMeta: () => clearStore("tileMeta"),

    // Settings / 設定
    async getSetting(key, fallback = null) {
      const row = await getOne("settings", key);
      return row ? row.value : fallback;
    },
    async setSetting(key, value) {
      return putOne("settings", { key, value });
    },
  };
})();
