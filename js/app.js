/* Field Atlas Browser Edition Main Controller
 * ブラウザ版現地ガイド メイン制御（現在地・方角・写真ピン・GPX軌跡追従・外部地図・圏外キャッシュ）
 */

(() => {
  "use strict";

  const PIN_META = {
    shooting:  { label: "撮影",   icon: "📷", color: "#0284c7" },
    bird:      { label: "鳥",     icon: "🐦", color: "#16a34a" },
    parking:   { label: "駐車",   icon: "🅿️", color: "#6366f1" },
    trailhead: { label: "入口",   icon: "🥾", color: "#d97706" },
    next_try:  { label: "次狙う", icon: "🎯", color: "#db2777" },
  };

  const TRACK_COLORS = ["#38bdf8", "#f97316", "#a855f7", "#10b981", "#eab308"];

  // Footprints / 足あと
  const FOOTPRINT_COLOR = "#fb7185";
  const FOOTPRINT_MAX_ACC_M = 40; // ignore coarse fixes / 誤差の大きい位置は残さない
  const FOOTPRINT_MIN_STEP_M = 5; // at least this far (or the accuracy, up to 20 m) / 最低この距離（誤差が大きければ誤差、最大 20 m）
  const FOOTPRINT_NEW_OUTING_MS = 6 * 3600 * 1000; // 6 h without a point starts a new day / 6 時間あいたら新しい足あと
  const FOOTPRINT_GAP_MS = 120 * 1000; // screen was off / 画面を消していた
  const FOOTPRINT_GAP_M = 30;
  const FOOTPRINT_SAVE_MS = 10 * 1000;

  // Return / 帰る
  const RETURN_PIN_RANGE_M = 10000; // parking pins farther than this belong to other places / これより遠い駐車のピンは別の場所のもの
  const RETURN_NEAR_PATH_M = 60; // the goal must be this close to the path to measure "the way you came" / 来た道で数えるのは戻り先が道のこの距離以内のとき

  const state = {
    map: null,
    baseLayers: {},
    activeLayerKey: "std",

    // Location & heading / 現在地・方角
    gpsWatchId: null,
    gpsLatLon: null,
    gpsAccuracy: null,
    gpsMarker: null,
    gpsCircle: null,
    compassEnabled: false,
    headingDeg: null,
    smoothHeadingDeg: null,
    slideScale: 1,
    heldRotationDeg: null, // map angle kept after a drag ends heading-up / 手で動かした後も保つ地図の角度
    showCompassOverlay: false,
    preferHeadingUp: false,
    navMode: "free", // "free" | "follow" | "heading_up"

    // Pins / ピン
    pins: [],
    pinMarkers: new Map(),
    editingPinId: null,
    draftLatLon: null,
    draftPhotoDataUrl: null,
    moveUnlocked: false,

    // Day folders: what is hidden on this phone's map. Kept apart from the pins and tracks,
    // so folder and item choices do not overwrite each other.
    // 日ごとのフォルダ：この端末の地図で隠すもの。ピンや軌跡とは別に持ち、フォルダと 1 件ずつの選択も分ける
    hiddenItems: new Set(), // "pin:<id>" | "track:<id>"
    hiddenFolders: new Set(), // folder keys / フォルダのキー
    openFolders: null, // null until the user opens or closes one / 自分で開け閉めするまで null
    peekPinId: null, // a hidden pin shown only while it is open / 開いている間だけ出す、隠し中のピン

    // Tracks / 軌跡
    tracks: [],
    trackLayers: new Map(),
    activeTrackId: null,
    trackProgress: null, // { key: "trackId:f|r", alongM } last along distance / 前回の道なり距離
    targetPinId: null,
    alertThresholdM: 30,

    // Footprints & return / 足あと・帰る
    footprints: [], // [{ lat, lon, t }]
    footprintLayers: [],
    footprintSaveTimer: 0,
    returnGoal: null, // { kind: "pin" | "footprint" | "track", pinId?, lat, lon, label }

    // Offline cache / 圏外キャッシュ
    cachingAbort: null,
    cacheZoomAuto: true, // zoom range follows the rectangle until set by hand / 手で変えるまで範囲は自動
    cacheRect: null,
    cacheHandles: [],
  };

  const $ = (id) => document.getElementById(id);

  function showToast(msg, ms = 2800) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add("hidden"), ms);
  }

  function uid(prefix = "id") {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  }

  function formatAutoTitle(pinType) {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const label = (PIN_META[pinType] || PIN_META.shooting).label;
    return `${stamp} ${label}`;
  }

  function closeAllSheets() {
    document.querySelectorAll(".fa-sheet").forEach((s) => s.classList.add("hidden"));
    hideCacheRect();
    if (state.peekPinId) {
      state.peekPinId = null;
      renderPinMarkers();
    }
  }

  function setActiveTab(tabName) {
    document.querySelectorAll(".fa-tab").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tab === tabName);
    });
  }

  // ------------------------------------------------------------------
  // Network & Service Worker / 通信状態 & Service Worker 登録
  // ------------------------------------------------------------------
  function updateNetStatus() {
    const online = navigator.onLine;
    $("net-dot").classList.toggle("offline", !online);
    $("net-pill").classList.toggle("offline", !online);
    $("net-pill").textContent = online ? "ONLINE" : "圏外";
  }

  function registerSW() {
    if (!("serviceWorker" in navigator)) return;
    let refreshing = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (refreshing) return;
      refreshing = true;
      window.location.reload();
    });
    navigator.serviceWorker
      .register("./sw.js")
      .then((reg) => {
        reg.update().catch(() => {});
        reg.addEventListener("updatefound", () => {
          const nw = reg.installing;
          if (!nw) return;
          nw.addEventListener("statechange", () => {
            if (nw.state === "installed" && navigator.serviceWorker.controller) {
              showToast("新しい版を反映しています…", 2000);
            }
          });
        });
      })
      .catch(() => {
        // Ignore SW errors on unsupported local contexts / 非対応環境では無視
      });
  }

  // ------------------------------------------------------------------
  // Map Init (4 GSI Layers) / 地理院地図 4種初期化
  // ------------------------------------------------------------------
  function initMap() {
    const { LAYERS } = window.FieldAtlasTiles;
    const gsiAttr = '&copy; <a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank" rel="noopener">国土地理院</a>';

    for (const [key, cfg] of Object.entries(LAYERS)) {
      state.baseLayers[key] = L.tileLayer(cfg.url, {
        attribution: gsiAttr,
        maxZoom: cfg.maxZoom,
        maxNativeZoom: cfg.maxNativeZoom,
        keepBuffer: 4,
        // Load the new level's tiles as soon as the level changes during a live zoom
        // 拡縮の途中でも段が変わったらすぐ新しい段の地図を読み込む
        updateWhenZooming: true,
      });
    }

    state.map = L.map("map", {
      center: [43.0642, 141.3469],
      zoom: 10,
      layers: [state.baseLayers.std],
      zoomControl: false,
      zoomSnap: 0.25,
      // Fade new tiles in over the old ones so level changes blend instead of popping
      // 新しい段の地図を古い地図の上にふわっと重ね、切り替わりを溶け込ませる
      fadeAnimation: true,
      doubleClickZoom: !L.Browser.touch,
      // Leaflet's pinch shrinks the map smaller than the screen when zooming out: own pinch below
      // Leaflet 標準のピンチは縮小時に地図が画面より小さくなるので使わず、下の独自ピンチで扱う
      touchZoom: false,
      attributionControl: false, // Permanent attribution is rendered in .fa-gsi-bar
    });

    const layerMap = {};
    for (const [key, cfg] of Object.entries(LAYERS)) {
      layerMap[cfg.label] = state.baseLayers[key];
    }
    L.control.layers(layerMap, {}, { position: "topright" }).addTo(state.map);
    L.control.scale({ imperial: false, position: "bottomright" }).addTo(state.map);
    // Leaflet does not know the map is rotated by CSS: give it positions and drags in map directions.
    // Leaflet は CSS の回転を知らないので、指の位置と動きを地図の向きに直して渡す
    const plainContainerPoint = state.map.mouseEventToContainerPoint;
    state.map.mouseEventToContainerPoint = function (e) {
      if (mapRotationDeg() === 0) return plainContainerPoint.call(this, e);
      const vr = document.querySelector(".fa-map-viewport").getBoundingClientRect();
      const fromCenter = L.point(e.clientX - vr.left - vr.width / 2, e.clientY - vr.top - vr.height / 2);
      return screenToMapVector(fromCenter).divideBy(state.slideScale).add(this.getSize().divideBy(2));
    };
    const plainDragUpdate = L.Draggable.prototype._updatePosition;
    L.Draggable.include({
      _updatePosition() {
        if (mapRotationDeg() !== 0) {
          const ev = this._lastEvent;
          const t = ev.touches && ev.touches.length ? ev.touches[0] : ev;
          const moved = L.point(t.clientX, t.clientY).subtract(this._startPoint);
          this._newPos = this._startPos.add(screenToMapVector(moved).divideBy(state.slideScale));
        }
        plainDragUpdate.call(this);
      },
    });

    // Handle for automated tests (tests/test_field_atlas_pwa.py) / 自動テスト用の参照
    window.__faMap = state.map;

    state.map.on("baselayerchange", (e) => {
      for (const [key, layer] of Object.entries(state.baseLayers)) {
        if (layer === e.layer) {
          state.activeLayerKey = key;
          const sel = $("cache-layer-select");
          if (sel) sel.value = key;
          break;
        }
      }
    });

    // Keep Leaflet's idea of the map size in step with the real box. On iOS (home-screen app) the
    // viewport height settles after start-up (safe area / toolbar) without a window resize, so Leaflet
    // kept the old size: its center sat above the real center, and the compass dial's cross (which is
    // centered in CSS) did not land on the current-location dot.
    // 地図の大きさを Leaflet に知らせ直す。iOS のホーム画面アプリは起動後に表示の高さが決まり直すが
    // window の resize が来ないため、Leaflet は古い大きさのままだった → 地図の中心が実際の中心とずれ、
    // CSS で真ん中に置いた盤の十字が現在地の点に重ならなかった。
    if ("ResizeObserver" in window) {
      new ResizeObserver(() => {
        // pan:false keeps what is on screen where it is; when following, re-center on the dot
        // pan:false で見えている地図は動かさない。追従中は現在地を真ん中に置き直す
        state.map.invalidateSize({ animate: false, pan: false });
        if (state.navMode !== "free" && state.gpsLatLon) {
          state.map.setView([state.gpsLatLon.lat, state.gpsLatLon.lon], state.map.getZoom(), { animate: false });
        }
      }).observe(state.map.getContainer());
    }

    // Save last viewport / 最後の表示位置を端末内に保存
    state.map.on("moveend", () => {
      const c = state.map.getCenter();
      window.FieldAtlasDB.setSetting("lastView", {
        lat: c.lat,
        lon: c.lng,
        zoom: state.map.getZoom(),
      }).catch(() => {});
    });

    // Long-press (contextmenu) on map to add pin / 地図長押しでピン追加
    state.map.on("contextmenu", (e) => {
      openNewPinSheet(e.latlng.lat, e.latlng.lng);
    });

    // A manual drag only ends following. The map keeps its angle: turning back to north (and resizing)
    // under the finger made the map jump somewhere else. 🧭 / 📍 return to following.
    // 手で動かしたら追従だけ止め、地図の角度はそのまま保つ。指の下で北向きに戻す（大きさも変わる）と
    // 地図が別の場所へ飛んでいた。追従へは 🧭・現在地ボタンで戻る
    state.map.on("dragstart", () => {
      stopFollowing();
    });

    // One-handed touch zoom on iOS Safari:
    // - Double-tap & release: instant zoom in (+1)
    // - Double-tap & hold + slide down/up: smooth 0.25-step zoom in/out (zero flicker with cached tiles)
    // - Single 2-finger tap: instant zoom out (-1)
    // 片手ズーム：ダブルタップで即拡大／2回目を押したまま上下スライドで 0.25 刻み拡縮
    const DOUBLE_TAP_MS = 380;
    const DOUBLE_TAP_PX = 48;
    const SLIDE_PX_PER_ZOOM = 55;
    let lastTapTime = 0;
    let lastTapX = 0;
    let lastTapY = 0;
    let oneFingerZoom = false;
    let zoomStartY = 0;
    let zoomStartLevel = 10;
    let lastAppliedZoom = 10;
    let zoomDragged = false;
    let tapStartX = 0;
    let tapStartY = 0;
    let singleMoved = false;
    let twoFingerStart = 0;
    let twoFingerMoved = false;
    let twoFingerOrigin = [];
    let pinch = null;
    let slideCenter = null;
    const mapEl = state.map.getContainer();
    const clampZoom = (z) => Math.max(state.map.getMinZoom(), Math.min(state.map.getMaxZoom(), z));

    const zoomAt = (clientX, clientY, delta) => {
      if (delta < 0) {
        smoothZoomOut();
        return;
      }
      const nextZoom = clampZoom(Math.round(state.map.getZoom()) + delta);
      if (nextZoom === state.map.getZoom()) return;
      // Always around the screen center, like the slide, the buttons and zoom-out. The thumb taps
      // near the bottom corner, so zooming around the tap point made the map drift each time.
      // スライド・ボタン・縮小と同じく常に画面の中心で拡大する。親指は下の隅をタップするので、
      // タップ位置を中心にすると拡大のたびに地図がずれていった。
      state.map.setZoom(nextZoom, { animate: true });
    };

    // Own pinch: same rule as the 1-finger slide (tile level = floor, CSS scale >= 1).
    // Free mode zooms around the fingers and follows them; heading-up / follow zooms around the center.
    // 独自ピンチ：1 本指スライドと同じ決まり（段は切り捨て・拡大率は 1 以上）。
    // 自由モードは指の間を中心に拡縮して指に付いて動く。回転・追従中は画面の中心で拡縮。
    const vpEl = document.querySelector(".fa-map-viewport");
    const midOf = (a, b) => L.point((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2);
    const distOf = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1;
    const pinchMove = (a, b) => {
      const map = state.map;
      const vr = vpEl.getBoundingClientRect();
      const screenCenter = L.point(vr.left + vr.width / 2, vr.top + vr.height / 2);
      const mid = midOf(a, b);
      if (!pinch) {
        // Measure from where the fingers first touched (not where the jitter threshold was crossed)
        // 起点は指を置いた位置（揺れのしきい値を越えた位置ではない）
        const [o1, o2] = twoFingerOrigin;
        const o = { a: { clientX: o1.x, clientY: o1.y }, b: { clientX: o2.x, clientY: o2.y } };
        const around = state.navMode === "free";
        const z0 = map.getZoom();
        pinch = {
          z0,
          d0: distOf(o.a, o.b),
          around,
          // latlng under the fingers at the start (map is unscaled here: CSS scale is 1)
          anchor: around
            ? map.unproject(map.project(map.getCenter(), z0).add(screenToMapVector(midOf(o.a, o.b).subtract(screenCenter))), z0)
            : null,
          target: z0,
          center: map.getCenter(),
        };
        liveZoomBegin();
      }
      const target = clampZoom(pinch.z0 + Math.log2(distOf(a, b) / pinch.d0));
      pinch.target = target;
      const level = clampZoom(Math.floor(target + 1e-6));
      if (pinch.around) {
        // Center that keeps the anchor under the fingers at the target zoom
        // 目標の倍率で、押し始めに指の下にあった地点が今の指の下に来る中心
        const offset = screenToMapVector(mid.subtract(screenCenter));
        pinch.center = map.unproject(map.project(pinch.anchor, target).subtract(offset), target);
        liveZoomMove(pinch.center, level);
      } else if (level !== map.getZoom()) {
        liveZoomMove(pinch.center, level);
      }
      applySlideScale(Math.pow(2, target - map.getZoom()));
    };
    const pinchEnd = () => {
      const handoff = clampZoom(Math.round(pinch.target * 4) / 4);
      const center = pinch.center;
      pinch = null;
      liveZoomEnd(center, handoff);
    };

    // iOS can cancel a touch (screenshot, system gesture): never leave the map scaled
    // iOS が操作を取り消したとき（スクリーンショット等）に拡大率を残さない
    mapEl.addEventListener(
      "touchcancel",
      () => {
        if (pinch) pinchEnd();
        if (oneFingerZoom) {
          oneFingerZoom = false;
          liveZoomEnd(slideCenter, clampZoom(Math.round(lastAppliedZoom * 4) / 4));
          state.map.dragging.enable();
        }
        twoFingerStart = 0;
        lastTapTime = 0;
        state.map.dragging.enable();
        applySlideScale(1);
      },
      { capture: true }
    );

    mapEl.addEventListener(
      "touchstart",
      (e) => {
        cancelZoomGlide();
        if (e.touches.length === 2) {
          twoFingerStart = Date.now();
          twoFingerMoved = false;
          twoFingerOrigin = Array.from(e.touches, (t) => ({ id: t.identifier, x: t.clientX, y: t.clientY }));
          lastTapTime = 0;
          pinch = null;
          // Cancel any 1-finger drag Leaflet already started; re-enabled when both fingers are up
          // 1 本指で始まったドラッグを止める（両方の指が離れたら戻す）
          state.map.dragging.disable();
          if (oneFingerZoom) {
            oneFingerZoom = false;
            liveZoomEnd(slideCenter, clampZoom(Math.round(lastAppliedZoom * 4) / 4));
          }
          return;
        }
        twoFingerStart = 0;
        if (e.touches.length !== 1) return;
        if (e.target.closest(".leaflet-marker-icon, .leaflet-control, button, a")) return;

        const t = e.touches[0];
        const now = Date.now();
        const dx = t.clientX - lastTapX;
        const dy = t.clientY - lastTapY;

        if (now - lastTapTime < DOUBLE_TAP_MS && dx * dx + dy * dy < DOUBLE_TAP_PX * DOUBLE_TAP_PX) {
          e.preventDefault();
          e.stopPropagation();
          oneFingerZoom = true;
          zoomDragged = false;
          zoomStartY = t.clientY;
          zoomStartLevel = state.map.getZoom();
          lastAppliedZoom = zoomStartLevel;
          slideCenter = state.map.getCenter();
          state.map.dragging.disable();
        } else {
          tapStartX = t.clientX;
          tapStartY = t.clientY;
          singleMoved = false;
        }
      },
      { passive: false, capture: true }
    );

    mapEl.addEventListener(
      "touchmove",
      (e) => {
        if (twoFingerStart) {
          e.preventDefault();
          e.stopPropagation();
          if (e.touches.length !== 2) return;
          // Small finger jitter still counts as a tap / 指の小さな揺れはタップのまま
          if (!twoFingerMoved) {
            for (const t of e.touches) {
              const o = twoFingerOrigin.find((p) => p.id === t.identifier);
              if (o && Math.hypot(t.clientX - o.x, t.clientY - o.y) > 14) twoFingerMoved = true;
            }
            if (!twoFingerMoved) return;
          }
          pinchMove(e.touches[0], e.touches[1]);
          return;
        }
        if (oneFingerZoom && e.touches.length === 1) {
          e.preventDefault();
          e.stopPropagation();
          const t = e.touches[0];
          const dy = t.clientY - zoomStartY;
          if (Math.abs(dy) > 8) zoomDragged = true;
          if (zoomDragged) {
            // Target zoom is measured from the gesture origin (never re-based) so the scale stays continuous
            // 目標の倍率は押し始めから測り、途中で起点を付け直さない（見た目が途切れない）
            const target = clampZoom(zoomStartLevel + dy / SLIDE_PX_PER_ZOOM);
            lastAppliedZoom = target;
            // Tile level = floor(target), so the CSS scale is always >= 1: the map never shrinks
            // smaller than the screen (no blank edges); new tiles fade in over the old ones
            // タイルの段は target の切り捨て → 拡大率は常に 1 以上で、地図が画面より小さくならない
            const level = clampZoom(Math.floor(target + 1e-6));
            liveZoomBegin();
            if (level !== state.map.getZoom()) liveZoomMove(slideCenter, level);
            applySlideScale(Math.pow(2, target - state.map.getZoom()));
          }
          return;
        }
        if (e.touches.length === 1) {
          const t = e.touches[0];
          if (Math.abs(t.clientX - tapStartX) > 16 || Math.abs(t.clientY - tapStartY) > 16) {
            singleMoved = true;
          }
        }
      },
      { passive: false, capture: true }
    );

    mapEl.addEventListener(
      "touchend",
      (e) => {
        if (twoFingerStart) {
          // First finger up ends the pinch; keep the size where the fingers stopped
          // 1 本目が離れたらピンチを終え、その大きさのまま止める
          if (pinch) pinchEnd();
          // Fingers often lift one after another: wait until both are up
          // 2 本の指は少しずれて離れるので、両方離れるまで待つ
          if (e.touches.length > 0) return;
          state.map.dragging.enable();
          const isTap = !twoFingerMoved && Date.now() - twoFingerStart < 450;
          twoFingerStart = 0;
          lastTapTime = 0;
          if (isTap) {
            // Run after Leaflet's own pinch-end handler, which would otherwise snap the zoom back
            // Leaflet のピンチ終了処理（倍率を元に戻す）の後で縮小する
            const t = e.changedTouches[0];
            const x = t.clientX, y = t.clientY;
            setTimeout(() => {
              // If Leaflet is still animating its snap-back, setZoom would be ignored: wait for it
              // 戻しの動きの最中は拡縮の指示が無視されるので、終わるのを待つ
              if (state.map._animatingZoom) state.map.once("zoomend", () => zoomAt(x, y, -1));
              else zoomAt(x, y, -1);
            }, 0);
          }
          return;
        }

        if (oneFingerZoom && e.touches.length === 0) {
          e.preventDefault();
          e.stopPropagation();
          oneFingerZoom = false;
          lastTapTime = 0;
          state.map.dragging.enable();
          if (zoomDragged) {
            // Stay where the finger stopped (nearest 0.25 step, almost no visible change)
            // 指を止めた大きさのまま（0.25 刻みに丸めるだけ）
            liveZoomEnd(slideCenter, clampZoom(Math.round(lastAppliedZoom * 4) / 4));
          } else {
            applySlideScale(1);
            const t = e.changedTouches[0];
            zoomAt(t.clientX, t.clientY, +1);
          }
          return;
        }

        if (e.touches.length > 0 || e.changedTouches.length !== 1) return;
        if (e.target.closest(".leaflet-marker-icon, .leaflet-control, button, a")) return;

        if (singleMoved) {
          lastTapTime = 0;
          return;
        }

        const t = e.changedTouches[0];
        const now = Date.now();
        lastTapTime = now;
        lastTapX = t.clientX;
        lastTapY = t.clientY;
      },
      { passive: false, capture: true }
    );
  }

  // ------------------------------------------------------------------
  // Geolocation & Heading Compass / 現在地・方角・ヘディングアップ
  // ------------------------------------------------------------------
  function buildGpsIcon() {
    const h = state.headingDeg;
    const cone =
      h != null
        ? `<svg width="28" height="28" viewBox="0 0 28 28" style="transform: rotate(${h}deg); transform-origin: 14px 14px;">
             <polygon points="14,1 20,12 14,9 8,12" fill="#38bdf8" opacity="0.92"/>
             <circle cx="14" cy="14" r="6" fill="#38bdf8" stroke="#ffffff" stroke-width="2.2"/>
           </svg>`
        : `<div class="fa-gps-dot"></div>`;
    return L.divIcon({
      className: "fa-gps-arrow",
      html: cone,
      iconSize: [28, 28],
      iconAnchor: [14, 14],
    });
  }

  function updateGpsMarker() {
    if (!state.gpsLatLon) return;
    const ll = [state.gpsLatLon.lat, state.gpsLatLon.lon];
    if (!state.gpsMarker) {
      state.gpsMarker = L.marker(ll, { icon: buildGpsIcon(), zIndexOffset: 1000, interactive: false }).addTo(state.map);
      state.gpsCircle = L.circle(ll, {
        radius: state.gpsAccuracy || 15,
        color: "#38bdf8",
        fillColor: "#38bdf8",
        fillOpacity: 0.14,
        weight: 1,
        interactive: false,
      }).addTo(state.map);
    } else {
      state.gpsMarker.setLatLng(ll);
      state.gpsMarker.setIcon(buildGpsIcon());
      state.gpsCircle.setLatLng(ll);
      if (state.gpsAccuracy) state.gpsCircle.setRadius(state.gpsAccuracy);
    }
  }

  function startGpsWatch(centerNow = false) {
    if (!("geolocation" in navigator)) {
      showToast("このブラウザは位置情報に未対応です");
      return;
    }
    if (state.gpsWatchId != null) {
      if (centerNow && state.gpsLatLon) {
        state.map.setView([state.gpsLatLon.lat, state.gpsLatLon.lon], Math.max(state.map.getZoom(), 15));
      }
      return;
    }

    state.gpsWatchId = navigator.geolocation.watchPosition(
      (pos) => {
        const { latitude, longitude, accuracy, heading } = pos.coords;
        state.gpsLatLon = { lat: latitude, lon: longitude };
        state.gpsAccuracy = accuracy;
        if (!state.compassEnabled && Number.isFinite(heading)) {
          state.headingDeg = heading;
        }
        addFootprint(latitude, longitude, accuracy);
        updateGpsMarker();
        updateTrackHud();

        // Start-up: put the current location in the middle (keep the last zoom). iOS often gives a
        // coarse fix first, so keep re-centering on better fixes for a few seconds unless the user
        // has moved the map. 起動時：現在地を真ん中に出す（倍率は前回のまま）。最初は粗い位置が
        // 来やすいので、数秒間はより正確な位置で置き直す（自分で動かしたらやめる）
        if (state.navMode === "free" && state.startupCenterUntil && Date.now() < state.startupCenterUntil) {
          if (state.startupBestAcc == null || accuracy < state.startupBestAcc * 0.8) {
            state.startupBestAcc = accuracy;
            state.map.setView([latitude, longitude], state.map.getZoom(), { animate: false });
          }
          return;
        }

        if (liveZooming) {
          // don't fight a zoom gesture in progress / 拡縮の操作中は地図を動かさない
        } else if (state.navMode === "follow" || state.navMode === "heading_up") {
          state.map.setView([latitude, longitude], state.map.getZoom(), { animate: true });
        } else if (centerNow) {
          centerNow = false;
          state.map.setView([latitude, longitude], Math.max(state.map.getZoom(), 15));
        }
      },
      (err) => {
        if (err.code === 1) {
          showToast("位置情報の許可が必要です（https・設定を確認）");
        } else {
          showToast("現在地を取得できませんでした");
        }
      },
      { enableHighAccuracy: true, maximumAge: 3000, timeout: 15000 }
    );
  }

  function handleOrientation(e) {
    let heading = null;
    if (typeof e.webkitCompassHeading === "number" && !Number.isNaN(e.webkitCompassHeading)) {
      heading = e.webkitCompassHeading;
    } else if (typeof e.alpha === "number" && !Number.isNaN(e.alpha)) {
      const screenAngle = (screen.orientation && typeof screen.orientation.angle === "number")
        ? screen.orientation.angle
        : (typeof window.orientation === "number" ? window.orientation : 0);
      heading = (360 - e.alpha + screenAngle) % 360;
    }
    if (heading == null) return;
    heading = ((heading % 360) + 360) % 360;

    // Continuous unwrapped smoothing (prevents 359° -> 1° backwards spin)
    // 0°/360° 境界での逆回転を防ぎ、滑らかに追従させる連続角度スムージング
    if (state.smoothHeadingDeg == null) {
      state.smoothHeadingDeg = heading;
    } else {
      const prevNorm = ((state.smoothHeadingDeg % 360) + 360) % 360;
      let delta = heading - prevNorm;
      if (delta > 180) delta -= 360;
      if (delta < -180) delta += 360;
      state.smoothHeadingDeg += delta * 0.32;
    }

    state.headingDeg = Math.round(((state.smoothHeadingDeg % 360) + 360) % 360);
    const btn = $("btn-compass");
    btn.classList.add("active");
    btn.textContent = `🧭 ${window.FieldAtlasGPX.bearingLabel(state.headingDeg)} ${state.headingDeg}°`;

    updateGpsMarker();
    applyMapRotation();
    updateCompassOverlay();
  }

  async function enableCompass() {
    if (state.compassEnabled) {
      if (!state.showCompassOverlay) setCompassOverlayVisible(true);
      showToast("方角センサーは有効です");
      return true;
    }
    try {
      const isIOSPerm =
        typeof DeviceOrientationEvent !== "undefined" &&
        typeof DeviceOrientationEvent.requestPermission === "function";
      if (isIOSPerm) {
        const res = await DeviceOrientationEvent.requestPermission();
        if (res !== "granted") {
          showToast("方角の許可が拒否されました");
          return false;
        }
        window.addEventListener("deviceorientation", handleOrientation, true);
      } else if ("ondeviceorientationabsolute" in window) {
        window.addEventListener("deviceorientationabsolute", handleOrientation, true);
      } else {
        window.addEventListener("deviceorientation", handleOrientation, true);
      }
      state.compassEnabled = true;
      $("btn-compass").classList.add("active");
      $("btn-compass").textContent = "🧭 ON";
      setCompassOverlayVisible(true);
      showToast("方角センサーとコンパス盤をオンにしました");
      return true;
    } catch {
      showToast("この端末では方角センサーを利用できません");
      return false;
    }
  }

  function buildCompassDial() {
    const dial = $("compass-dial");
    if (!dial || dial.childElementCount > 0) return;

    const cx = 140;
    const cy = 140;
    const rOuter = 94;
    const parts = [];

    // Crisp white halo ring + crimson main ring (readable on light & dark GSI maps)
    // 明るい地形図でも暗い航空写真でもくっきり見える白縁＋臙脂リング
    parts.push(`<circle cx="${cx}" cy="${cy}" r="${rOuter}" fill="none" stroke="rgba(255,255,255,0.88)" stroke-width="4" />`);
    parts.push(`<circle cx="${cx}" cy="${cy}" r="${rOuter}" fill="none" stroke="#991b1b" stroke-width="1.8" />`);

    // 5°, 10°, 30° ticks around 360° / 全周 5°・10°・30° 目盛り
    for (let deg = 0; deg < 360; deg += 5) {
      const is30 = deg % 30 === 0;
      const is10 = deg % 10 === 0;
      const len = is30 ? 9 : is10 ? 6 : 3.5;
      const sw = is30 ? 2 : is10 ? 1.4 : 1;
      const y1 = cy - rOuter;
      const y2 = cy - rOuter - len;
      parts.push(
        `<line x1="${cx}" y1="${y1}" x2="${cx}" y2="${y2}" stroke="rgba(255,255,255,0.85)" stroke-width="${sw + 1.8}" transform="rotate(${deg} ${cx} ${cy})" />`,
        `<line x1="${cx}" y1="${y1}" x2="${cx}" y2="${y2}" stroke="#991b1b" stroke-width="${sw}" transform="rotate(${deg} ${cx} ${cy})" />`
      );
    }

    // Radial degree numbers every 30° inside the ring / 内側に 30° 刻みの角度数字
    for (let deg = 0; deg < 360; deg += 30) {
      parts.push(
        `<text x="${cx}" y="${cy - rOuter + 15}" text-anchor="middle" class="fa-compass-num" transform="rotate(${deg} ${cx} ${cy})">${deg}</text>`
      );
    }

    // 8 cardinal & intercardinal labels outside the ring / 外側に 8 方位ラベル
    const dirs = [
      { deg: 0, label: "N", cls: "fa-compass-n", offset: 18 },
      { deg: 45, label: "NE", cls: "fa-compass-dir-sub", offset: 15 },
      { deg: 90, label: "E", cls: "fa-compass-dir", offset: 16 },
      { deg: 135, label: "SE", cls: "fa-compass-dir-sub", offset: 15 },
      { deg: 180, label: "S", cls: "fa-compass-dir", offset: 16 },
      { deg: 225, label: "SW", cls: "fa-compass-dir-sub", offset: 15 },
      { deg: 270, label: "W", cls: "fa-compass-dir", offset: 16 },
      { deg: 315, label: "NW", cls: "fa-compass-dir-sub", offset: 15 },
    ];
    for (const d of dirs) {
      parts.push(
        `<text x="${cx}" y="${cy - rOuter - d.offset}" text-anchor="middle" class="${d.cls}" transform="rotate(${d.deg} ${cx} ${cy})">${d.label}</text>`
      );
    }

    // Small North pointer triangle right under N / N 直下の北向き三角
    parts.push(`<polygon points="${cx},${cy - rOuter - 1} ${cx - 5},${cy - rOuter - 11} ${cx + 5},${cy - rOuter - 11}" fill="#b91c1c" stroke="#ffffff" stroke-width="1.2" />`);

    dial.innerHTML = parts.join("");
  }

  function updateCompassOverlay() {
    const ov = $("compass-overlay");
    if (!ov) return;
    ov.classList.toggle("hidden", !state.showCompassOverlay);
    $("btn-compass-overlay").classList.toggle("active", state.showCompassOverlay);
    if (!state.showCompassOverlay) return;

    buildCompassDial();

    const dial = $("compass-dial");
    const needle = $("compass-needle");
    const degText = $("compass-deg-text");
    const h = state.smoothHeadingDeg != null ? state.smoothHeadingDeg : 0;

    // The dial turns with the map so red N is true North; the blue pointer shows the facing heading
    // (straight up in heading-up). 盤は地図と一緒に回り、針は向いている方角を指す
    const rot = mapRotationDeg();
    dial.setAttribute("transform", `rotate(${rot.toFixed(1)} 140 140)`);
    needle.setAttribute("transform", `rotate(${(h + rot).toFixed(1)} 140 140)`);

    if (state.smoothHeadingDeg != null) {
      const disp = (((state.smoothHeadingDeg % 360) + 360) % 360).toFixed(1);
      degText.textContent = `${disp}°`;
    } else {
      degText.textContent = "—°";
    }
  }

  function setCompassOverlayVisible(show) {
    state.showCompassOverlay = !!show;
    window.FieldAtlasDB.setSetting("showCompassOverlay", state.showCompassOverlay).catch(() => {});
    updateCompassOverlay();
  }

  // Slide scale is kept in state so heading-up rotation updates do not wipe it mid-gesture
  // スライド中の拡大率は state に置き、方角の更新で回転を書き直しても消えないようにする
  function applySlideScale(scale) {
    state.slideScale = scale;
    $("map").style.transform = buildMapTransform();
  }

  // Live zoom, the way Leaflet's own pinch moves the map (map._move with pinch:true).
  // setZoom/setView without animation fire "viewprereset", which makes the tile layer throw away
  // every tile, so each level switch flashed. _move keeps the old level's tiles in place at the same
  // position and size, and the new level's tiles fade in on top of them (like 地理院地図).
  // 拡縮の途中の動かし方は Leaflet 自身のピンチと同じ（pinch:true の _move）。アニメなしの
  // setZoom/setView は全タイルを捨てる処理（viewprereset）が走り、段の切り替えのたびに地図が消えていた。
  // _move なら古い段の地図を同じ位置・大きさのまま残し、新しい段の地図をその上に重ねて混ぜる。
  let liveZooming = false;
  function liveZoomBegin() {
    if (liveZooming) return;
    liveZooming = true;
    state.map._stop();
    state.map._moveStart(true, false);
  }
  function liveZoomMove(center, zoom) {
    state.map._move(center, zoom, { pinch: true, round: false });
  }
  function liveZoomEnd(center, zoom) {
    if (!liveZooming) {
      applySlideScale(1);
      return;
    }
    liveZooming = false;
    // Final move without the pinch flag lets the tile layer tidy up (old tiles stay until new ones load)
    // 最後は pinch なしで動かし、タイルの後片付けをさせる（新しい地図が届くまで古い地図は残る）
    state.map._move(center, zoom, { round: false });
    applySlideScale(1);
    state.map._moveEnd(true);
  }

  let zoomGlideRaf = 0;
  let zoomGlide = null;
  function cancelZoomGlide() {
    if (!zoomGlideRaf) return;
    cancelAnimationFrame(zoomGlideRaf);
    zoomGlideRaf = 0;
    const visual = state.map.getZoom() + Math.log2(state.slideScale);
    liveZoomEnd(zoomGlide.center, Math.round(visual * 4) / 4);
    zoomGlide = null;
  }

  // Zoom out one level without ever showing the map smaller than the screen:
  // switch to the lower level at once, hold the old size with CSS scale 2, then glide the scale to 1
  // while the wider tiles fade in. Leaflet's own zoom-out animation shrinks the map and shows blank edges.
  // 1 段縮小：先に下の段へ切り替えて拡大率 2 で同じ大きさを保ち、拡大率を 1 まで動かす
  // （Leaflet 標準の縮小は地図が小さくなって周りが白く見えるため使わない）
  function smoothZoomOut() {
    cancelZoomGlide();
    const map = state.map;
    const from = map.getZoom();
    const to = Math.max(map.getMinZoom(), Math.ceil(from - 1 - 1e-6));
    if (to >= from) return;
    const center = map.getCenter();
    zoomGlide = { center };
    liveZoomBegin();
    liveZoomMove(center, to);
    const startScale = Math.pow(2, from - to);
    const t0 = performance.now();
    const DURATION = 300;
    const step = (now) => {
      const k = Math.min(1, (now - t0) / DURATION);
      const ease = 1 - Math.pow(1 - k, 3);
      applySlideScale(Math.pow(startScale, 1 - ease));
      if (k < 1) {
        zoomGlideRaf = requestAnimationFrame(step);
      } else {
        zoomGlideRaf = 0;
        zoomGlide = null;
        liveZoomEnd(center, to);
      }
    };
    applySlideScale(startScale);
    zoomGlideRaf = requestAnimationFrame(step);
  }

  // Rotation (heading-up) + temporary 1-finger slide scale, combined so neither overwrites the other
  // 方角の回転と 1 本指スライド中の拡大率を 1 つにまとめる（片方がもう片方を消さないように）
  function mapRotationDeg() {
    if (state.navMode === "heading_up") return state.smoothHeadingDeg != null ? -state.smoothHeadingDeg : 0;
    return state.heldRotationDeg ?? 0;
  }

  // Screen direction -> direction on the rotated map / 画面上の向きを、回った地図の上の向きに直す
  function screenToMapVector(v) {
    const a = (-mapRotationDeg() * Math.PI) / 180;
    return L.point(v.x * Math.cos(a) - v.y * Math.sin(a), v.x * Math.sin(a) + v.y * Math.cos(a));
  }

  // Stop following the current location; the map keeps its angle / 現在地の追従をやめる（地図の角度は保つ）
  function stopFollowing() {
    state.startupCenterUntil = 0; // user took over / 自分で動かしたら起動時の真ん中合わせをやめる
    if (state.navMode === "free") return;
    if (state.navMode === "heading_up") state.heldRotationDeg = mapRotationDeg();
    state.navMode = "free";
    $("btn-heading-mode").classList.remove("active");
    $("btn-gps").classList.remove("active");
    updateCompassOverlay();
  }

  // Back to north-up before using the visible area: the rotated map is larger than the screen
  // 見えている範囲を使う前に北向きへ戻す（回した地図は画面より大きく、範囲が広く出る）
  function releaseHeldRotation() {
    if (state.heldRotationDeg == null) return;
    state.heldRotationDeg = null;
    applyMapRotation();
    updateCompassOverlay();
  }

  function buildMapTransform() {
    const parts = [];
    if (state.navMode === "heading_up" || state.heldRotationDeg != null) {
      parts.push(`rotate(${mapRotationDeg().toFixed(1)}deg)`);
    }
    if (state.slideScale !== 1) parts.push(`scale(${state.slideScale.toFixed(4)})`);
    return parts.join(" ");
  }

  function applyMapRotation() {
    const vp = document.querySelector(".fa-map-viewport");
    const mapEl = $("map");
    const isHU = state.navMode === "heading_up" || state.heldRotationDeg != null;
    const wasHU = vp.classList.contains("heading-up");

    if (isHU) {
      if (!wasHU) {
        const c = state.gpsLatLon ? [state.gpsLatLon.lat, state.gpsLatLon.lon] : state.map.getCenter();
        vp.classList.add("heading-up");
        state.map.invalidateSize({ animate: false });
        state.map.setView(c, state.map.getZoom(), { animate: false });
      }
      mapEl.style.transform = buildMapTransform();
    } else {
      if (wasHU) {
        const c = state.map.getCenter();
        vp.classList.remove("heading-up");
        mapEl.style.transform = buildMapTransform();
        state.map.invalidateSize({ animate: false });
        state.map.setView(c, state.map.getZoom(), { animate: false });
      } else {
        mapEl.style.transform = buildMapTransform();
      }
    }
  }

  async function setNavMode(mode) {
    if (mode === "heading_up" && !state.compassEnabled) {
      const ok = await enableCompass();
      if (!ok) return;
    }
    state.navMode = mode;
    state.heldRotationDeg = null;
    const btnH = $("btn-heading-mode");
    const btnG = $("btn-gps");

    btnH.classList.toggle("active", mode === "heading_up");
    btnG.classList.toggle("active", mode === "follow" || mode === "heading_up");

    if (mode === "heading_up") {
      state.preferHeadingUp = true;
      startGpsWatch(true);
      showToast("ヘディングアップ（進行方向を上）");
    } else if (mode === "follow") {
      startGpsWatch(true);
      showToast("現在地を追従（北を上）");
    }
    applyMapRotation();
    updateCompassOverlay();
  }

  // ------------------------------------------------------------------
  // Photo Pins (5 types, camera/library, drag lock) / 写真付きピン
  // ------------------------------------------------------------------
  function createPinMarker(pin) {
    const meta = PIN_META[pin.pinType] || PIN_META.shooting;
    // Red map pin; the tip points at the spot, the kind shows as the picture in the head
    // 赤いピン。先が地点を指し、種類は頭の中の絵で見分ける
    const icon = L.divIcon({
      className: "",
      html: `<div class="fa-pin-badge">
               <svg class="fa-pin-shape" viewBox="0 0 32 44" width="32" height="44" aria-hidden="true">
                 <path d="M16 1.5C8 1.5 1.5 7.8 1.5 15.6c0 10.4 12.6 25.3 13.6 26.5a1.2 1.2 0 0 0 1.8 0c1-1.2 13.6-16.1 13.6-26.5C30.5 7.8 24 1.5 16 1.5z"
                       fill="#dc2626" stroke="#ffffff" stroke-width="2"/>
                 <circle cx="16" cy="15.5" r="10" fill="#ffffff"/>
               </svg>
               <span class="fa-pin-emoji">${meta.icon}</span>
             </div>`,
      iconSize: [32, 44],
      iconAnchor: [16, 43],
    });
    const marker = L.marker([pin.lat, pin.lon], {
      icon,
      draggable: false,
    }).addTo(state.map);

    marker.on("click", () => openEditPinSheet(pin.id));
    marker.on("dragend", async () => {
      const ll = marker.getLatLng();
      pin.lat = ll.lat;
      pin.lon = ll.lng;
      await window.FieldAtlasDB.savePin(pin);
      $("pin-coord-text").textContent = `${pin.lat.toFixed(6)}, ${pin.lon.toFixed(6)}`;
      updateTrackHud();
      showToast("ピンの位置を更新しました");
    });

    state.pinMarkers.set(pin.id, marker);
  }

  function renderPinMarkers() {
    for (const m of state.pinMarkers.values()) {
      state.map.removeLayer(m);
    }
    state.pinMarkers.clear();
    for (const pin of state.pins) {
      if (isPinOnMap(pin)) createPinMarker(pin);
    }
  }

  function renderAllPins() {
    renderPinMarkers();
    renderLibrary();
    if (state.returnGoal) updateReturnHud(); // the goal pin may have moved / 戻り先のピンが動いたかもしれない
  }

  // ------------------------------------------------------------------
  // Day folders: show / hide on the map / 日ごとのフォルダ（地図に出す・隠す）
  // ------------------------------------------------------------------
  function isPinSelected(pin) {
    return (
      !state.hiddenItems.has(`pin:${pin.id}`) &&
      !state.hiddenFolders.has(window.FieldAtlasLibrary.pinFolderKey(pin, state.tracks))
    );
  }

  function isTrackSelected(track) {
    return (
      !state.hiddenItems.has(`track:${track.id}`) &&
      !state.hiddenFolders.has(window.FieldAtlasLibrary.trackFolderKey(track))
    );
  }

  // What guidance is using stays on the map even when hidden / 案内に使っているものは、隠していても地図に出す
  function isPinInUse(pin) {
    return pin.id === state.targetPinId || (state.returnGoal?.kind === "pin" && state.returnGoal.pinId === pin.id);
  }

  function isPinOnMap(pin) {
    return isPinSelected(pin) || isPinInUse(pin) || pin.id === state.peekPinId;
  }

  function isTrackOnMap(track) {
    return isTrackSelected(track) || track.id === state.activeTrackId;
  }

  function saveVisibility() {
    window.FieldAtlasDB
      .setSetting("visibility", { items: [...state.hiddenItems], folders: [...state.hiddenFolders] })
      .catch(() => showToast("表示の選択を保存できませんでした"));
  }

  function applyVisibility() {
    saveVisibility();
    renderAllPins();
    renderTracksOnMap();
  }

  function forgetVisibility(itemKey) {
    if (state.hiddenItems.delete(itemKey)) saveVisibility();
  }

  function flip(set, key) {
    if (!set.delete(key)) set.add(key);
  }

  function getFolders() {
    return window.FieldAtlasLibrary.buildFolders(state.pins, state.tracks);
  }

  function toggleFolderVisible(key) {
    flip(state.hiddenFolders, key);
    applyVisibility();
    const folder = getFolders().find((f) => f.key === key);
    if (!folder || !state.hiddenFolders.has(key)) return;
    const inUse = folder.pins.some(isPinInUse) || folder.tracks.some((t) => t.id === state.activeTrackId);
    if (inUse) showToast("案内に使っているものは、案内が終わるまで地図に出しておきます", 3500);
  }

  function toggleItemVisible(itemKey, folderKey) {
    flip(state.hiddenItems, itemKey);
    applyVisibility();
    const [kind, id] = [itemKey.slice(0, itemKey.indexOf(":")), itemKey.slice(itemKey.indexOf(":") + 1)];
    if (state.hiddenItems.has(itemKey)) {
      const pin = kind === "pin" && state.pins.find((p) => p.id === id);
      if (kind === "track" ? id === state.activeTrackId : pin && isPinInUse(pin)) {
        showToast("案内に使っているので、案内が終わるまで地図に出しておきます", 3500);
      }
    } else if (state.hiddenFolders.has(folderKey)) {
      showToast("フォルダが隠し中です。フォルダの 👁 も押すと地図に出ます", 3500);
    }
  }

  function setAllVisible(visible) {
    state.hiddenFolders = new Set(visible ? [] : getFolders().map((f) => f.key));
    if (visible) state.hiddenItems.clear();
    applyVisibility();
    showToast(visible ? "すべて地図に出しました" : "すべて地図から隠しました", 1800);
  }

  function eyeButton(attrs, shown, name) {
    const label = `${name}を地図に${shown ? "出しています" : "出していません"}`;
    return `<button type="button" class="fa-eye-btn ${shown ? "" : "off"}" ${attrs}
      aria-pressed="${shown}" aria-label="${escapeHtml(label)}">${shown ? "👁" : "－"}</button>`;
  }

  function isFolderOpen(folder, folders) {
    if (state.openFolders) return state.openFolders.has(folder.key);
    // At first: the newest day and the places / 初めは、いちばん新しい日と「いつも使う場所」
    return folder === folders[0] || folder.key === window.FieldAtlasLibrary.PLACES_KEY;
  }

  function toggleFolderOpen(key) {
    const folders = getFolders();
    if (!state.openFolders) {
      state.openFolders = new Set(folders.filter((f) => isFolderOpen(f, folders)).map((f) => f.key));
    }
    flip(state.openFolders, key);
    renderLibrary();
  }

  function libraryTrackRow(t) {
    const active = t.id === state.activeTrackId;
    return `
      <div class="fa-list-item ${active ? "active" : ""}" data-track-id="${escapeHtml(t.id)}">
        <div class="fa-list-main">
          <div class="fa-list-title">🥾 ${escapeHtml(t.name)}</div>
          <div class="fa-list-sub">ルート ${window.FieldAtlasGPX.formatDist(t.totalDistM)}${active ? " ・ 案内中" : ""}</div>
        </div>
        ${eyeButton(`data-eye-item="track:${escapeHtml(t.id)}"`, !state.hiddenItems.has(`track:${t.id}`), t.name)}
      </div>`;
  }

  function libraryPinRow(p, folderKey) {
    const meta = PIN_META[p.pinType] || PIN_META.shooting;
    const thumb = p.photoDataUrl
      ? `<img class="fa-list-thumb" src="${escapeHtml(p.photoDataUrl)}" alt="写真" loading="lazy" />`
      : `<div class="fa-list-thumb fa-list-thumb-none">写真なし</div>`;
    const ms = window.FieldAtlasLibrary.toMs(p.createdAt);
    const isDay = folderKey !== window.FieldAtlasLibrary.PLACES_KEY;
    const time = isDay && ms != null
      ? new Date(ms).toLocaleTimeString("ja-JP", { hour: "numeric", minute: "2-digit" })
      : "";
    const sub = [time, p.memo].filter(Boolean).join(" ・ ");
    return `
      <div class="fa-list-item" data-pin-id="${escapeHtml(p.id)}">
        ${thumb}
        <div class="fa-list-main">
          <div class="fa-list-title">${meta.icon} ${escapeHtml(p.title)}</div>
          <div class="fa-list-sub">${escapeHtml(sub)}</div>
        </div>
        ${eyeButton(`data-eye-item="pin:${escapeHtml(p.id)}"`, !state.hiddenItems.has(`pin:${p.id}`), p.title)}
      </div>`;
  }

  function renderLibrary() {
    const list = $("pins-list");
    const folders = getFolders();
    $("library-all-row").classList.toggle("hidden", folders.length === 0);
    if (folders.length === 0) {
      list.innerHTML = `<div class="fa-hint">保存されたピンとルートはまだありません。</div>`;
      return;
    }
    list.innerHTML = folders
      .map((f) => {
        const open = isFolderOpen(f, folders);
        const shown = !state.hiddenFolders.has(f.key);
        const photos = f.pins.filter((p) => p.photoDataUrl).length;
        const counts = [
          ["写真", photos],
          ["写真なしのピン", f.pins.length - photos],
          ["ルート", f.tracks.length],
        ]
          .filter(([, n]) => n > 0)
          .map(([name, n]) => `${name} ${n}`)
          .join("・");
        // Closed folders hold no rows, so many photos stay light / 閉じたフォルダは中身を作らず、写真が多くても軽くする
        const body = open
          ? `<div class="fa-folder-body">${f.tracks.map(libraryTrackRow).join("")}${f.pins
              .map((p) => libraryPinRow(p, f.key))
              .join("")}</div>`
          : "";
        return `
          <div class="fa-folder ${shown ? "" : "off"}" data-folder="${f.key}">
            <div class="fa-folder-head">
              <button type="button" class="fa-folder-toggle" aria-expanded="${open}">
                <span class="fa-folder-arrow">${open ? "▼" : "▶"}</span>
                <span class="fa-folder-name">${f.label}</span>
                <span class="fa-folder-count">${counts}${shown ? "" : "（隠し中）"}</span>
              </button>
              ${eyeButton("data-eye-folder", shown, f.label)}
            </div>
            ${body}
          </div>`;
      })
      .join("");
  }

  function handleLibraryClick(e) {
    const folderKey = e.target.closest(".fa-folder")?.dataset.folder;
    if (!folderKey) return;
    const eye = e.target.closest(".fa-eye-btn");
    if (eye) {
      if (eye.dataset.eyeItem) toggleItemVisible(eye.dataset.eyeItem, folderKey);
      else toggleFolderVisible(folderKey);
      return;
    }
    if (e.target.closest(".fa-folder-toggle")) {
      toggleFolderOpen(folderKey);
      return;
    }
    const row = e.target.closest(".fa-list-item");
    if (!row) return;
    if (row.dataset.trackId) {
      selectActiveTrack(row.dataset.trackId, true);
      closeAllSheets();
      setActiveTab("map");
      return;
    }
    const pin = state.pins.find((x) => x.id === row.dataset.pinId);
    if (!pin) return;
    // The photo opens big; the rest of the row opens the pin / 写真は大きく、行のほかの所はピンを開く
    if (e.target.closest("img.fa-list-thumb")) {
      openPhotoViewer(pin.photoDataUrl, pin.title, pin.id);
      return;
    }
    state.map.setView([pin.lat, pin.lon], Math.max(state.map.getZoom(), 15));
    openEditPinSheet(pin.id);
  }

  // Show a hidden pin for now, until another sheet opens or closes
  // 隠し中のピンを、次に欄を開け閉めするまでだけ出す
  function peekPin(pin) {
    if (state.pinMarkers.has(pin.id)) return;
    state.peekPinId = pin.id;
    createPinMarker(pin);
  }

  function showViewerPinOnMap() {
    const pin = state.pins.find((p) => p.id === state.viewerPinId);
    closePhotoViewer();
    if (!pin) return;
    closeAllSheets();
    setActiveTab("map");
    stopFollowing();
    state.map.setView([pin.lat, pin.lon], Math.max(state.map.getZoom(), 15));
    if (!isPinOnMap(pin)) showToast("隠し中のピンを、いまだけ出しています");
    peekPin(pin);
  }

  function openPhotoViewer(src, caption, pinId = null) {
    if (!src) return;
    state.viewerPinId = pinId;
    $("btn-viewer-map").classList.toggle("hidden", !pinId);
    $("photo-viewer-img").src = src;
    $("photo-viewer-caption").textContent = caption || "";
    $("photo-viewer").classList.remove("hidden");
  }

  function closePhotoViewer() {
    $("photo-viewer").classList.add("hidden");
    $("photo-viewer-img").src = "";
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function setPinTypeUI(type) {
    document.querySelectorAll("#pin-type-row .fa-type-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.type === type);
    });
  }

  function getSelectedPinType() {
    const active = document.querySelector("#pin-type-row .fa-type-btn.active");
    return active ? active.dataset.type : "shooting";
  }

  function setDraftPhoto(dataUrl) {
    state.draftPhotoDataUrl = dataUrl || null;
    if (dataUrl) {
      $("pin-photo-img").src = dataUrl;
      $("pin-photo-wrap").classList.remove("hidden");
    } else {
      $("pin-photo-img").src = "";
      $("pin-photo-wrap").classList.add("hidden");
    }
  }

  function openNewPinSheet(lat, lon) {
    closeAllSheets();
    state.editingPinId = null;
    state.draftLatLon = { lat, lon };
    state.moveUnlocked = false;

    $("pin-sheet-title").textContent = "📍 新しいピンを登録";
    setPinTypeUI("shooting");
    setDraftPhoto(null);
    $("pin-title-input").value = "";
    $("pin-memo-input").value = "";
    $("pin-coord-text").textContent = `${lat.toFixed(6)}, ${lon.toFixed(6)}`;

    $("pin-move-row").classList.add("hidden");
    $("pin-handoff-row").classList.add("hidden");
    $("btn-target-pin").classList.add("hidden");
    $("btn-delete-pin").classList.add("hidden");
    $("pin-sheet").classList.remove("hidden");
  }

  function openEditPinSheet(pinId) {
    const pin = state.pins.find((p) => p.id === pinId);
    if (!pin) return;
    closeAllSheets();
    peekPin(pin);

    state.editingPinId = pin.id;
    state.draftLatLon = { lat: pin.lat, lon: pin.lon };
    state.moveUnlocked = false;

    // Lock all markers first / まず全ピンをロック
    for (const [id, m] of state.pinMarkers.entries()) {
      m.dragging?.disable();
      m.getElement()?.querySelector(".fa-pin-badge")?.classList.remove("moving");
    }

    $("pin-sheet-title").textContent = "📍 ピンの詳細";
    setPinTypeUI(pin.pinType || "shooting");
    setDraftPhoto(pin.photoDataUrl || null);
    $("pin-title-input").value = pin.title || "";
    $("pin-memo-input").value = pin.memo || "";
    $("pin-coord-text").textContent = `${pin.lat.toFixed(6)}, ${pin.lon.toFixed(6)}`;

    $("pin-move-row").classList.remove("hidden");
    $("pin-lock-status").textContent = "🔒 位置は固定されています";
    $("btn-toggle-move").textContent = "位置を直す";

    // External map handoff links / Apple・Google マップへの受け渡し
    $("link-apple-maps").href = `https://maps.apple.com/?daddr=${pin.lat.toFixed(6)},${pin.lon.toFixed(6)}&dirflg=d`;
    $("link-google-maps").href = `https://www.google.com/maps/dir/?api=1&destination=${pin.lat.toFixed(6)},${pin.lon.toFixed(6)}`;
    $("pin-handoff-row").classList.remove("hidden");

    $("btn-target-pin").classList.toggle("hidden", !state.activeTrackId);
    $("btn-delete-pin").classList.remove("hidden");
    $("pin-sheet").classList.remove("hidden");
  }

  function togglePinMoveLock() {
    if (!state.editingPinId) return;
    const marker = state.pinMarkers.get(state.editingPinId);
    if (!marker) return;

    state.moveUnlocked = !state.moveUnlocked;
    const badge = marker.getElement()?.querySelector(".fa-pin-badge");

    if (state.moveUnlocked) {
      marker.dragging.enable();
      badge?.classList.add("moving");
      $("pin-lock-status").textContent = "🔓 ドラッグで位置を直せます";
      $("btn-toggle-move").textContent = "位置を固定する";
      showToast("ピンをドラッグして位置を直せます");
    } else {
      marker.dragging.disable();
      badge?.classList.remove("moving");
      $("pin-lock-status").textContent = "🔒 位置は固定されています";
      $("btn-toggle-move").textContent = "位置を直す";
    }
  }

  async function saveCurrentPin() {
    const pinType = getSelectedPinType();
    const rawTitle = $("pin-title-input").value.trim();
    const title = rawTitle || formatAutoTitle(pinType);
    const memo = $("pin-memo-input").value.trim();

    if (state.editingPinId) {
      const pin = state.pins.find((p) => p.id === state.editingPinId);
      if (!pin) return;
      pin.pinType = pinType;
      pin.title = title;
      pin.memo = memo;
      pin.photoDataUrl = state.draftPhotoDataUrl;
      await window.FieldAtlasDB.savePin(pin);
      renderAllPins();
      closeAllSheets();
      showToast("ピンを更新しました");
    } else {
      const pin = {
        id: uid("pin"),
        pinType,
        title,
        memo,
        lat: state.draftLatLon.lat,
        lon: state.draftLatLon.lon,
        photoDataUrl: state.draftPhotoDataUrl,
        createdAt: new Date().toISOString(),
      };
      state.pins.push(pin);
      await window.FieldAtlasDB.savePin(pin);
      renderAllPins();
      closeAllSheets();
      showToast(isPinOnMap(pin) ? "ピンを保存しました" : "ピンを保存しました（フォルダが隠し中なので地図には出ません）");
    }
  }

  async function deleteCurrentPin() {
    if (!state.editingPinId) return;
    const id = state.editingPinId;
    state.pins = state.pins.filter((p) => p.id !== id);
    if (state.targetPinId === id) {
      state.targetPinId = null;
      updateTrackHud();
    }
    await window.FieldAtlasDB.deletePin(id);
    forgetVisibility(`pin:${id}`);
    renderAllPins();
    closeAllSheets();
    showToast("ピンを削除しました");
  }

  function compressImageFile(file, maxDim = 1200, quality = 0.82) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(reader.error);
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error("画像を読み込めませんでした"));
        img.onload = () => {
          let w = img.width;
          let h = img.height;
          if (w > maxDim || h > maxDim) {
            const scale = maxDim / Math.max(w, h);
            w = Math.round(w * scale);
            h = Math.round(h * scale);
          }
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL("image/jpeg", quality));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  async function handlePhotoSelected(e) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const dataUrl = await compressImageFile(file);
      setDraftPhoto(dataUrl);
    } catch (err) {
      showToast(err.message || "写真の読み込みに失敗しました");
    }
  }

  function downloadText(filename, text, mime = "application/octet-stream") {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ------------------------------------------------------------------
  // GPX Track Following / 前の軌跡をたどる
  // ------------------------------------------------------------------
  function renderTracksOnMap() {
    for (const layer of state.trackLayers.values()) {
      state.map.removeLayer(layer);
    }
    state.trackLayers.clear();

    state.tracks.forEach((t, idx) => {
      if (!t.points || t.points.length < 2 || !isTrackOnMap(t)) return;
      const isActive = t.id === state.activeTrackId;
      const color = isActive ? "#38bdf8" : TRACK_COLORS[idx % TRACK_COLORS.length];
      const poly = L.polyline(
        t.points.map((p) => [p.lat, p.lon]),
        {
          color,
          weight: isActive ? 5 : 3,
          opacity: isActive ? 0.95 : 0.6,
        }
      ).addTo(state.map);
      poly.on("click", () => selectActiveTrack(t.id));
      state.trackLayers.set(t.id, poly);
    });
  }

  function renderTracksList() {
    renderLibrary(); // the day folders list the tracks too / 日ごとのフォルダにもルートが並ぶ
    const list = $("tracks-list");
    if (state.tracks.length === 0) {
      list.innerHTML = `<div class="fa-hint">読み込まれた GPX 軌跡はまだありません。Apple Watch や他アプリで書き出した <code>.gpx</code> を選んでください。</div>`;
      return;
    }
    list.innerHTML = state.tracks
      .map((t) => {
        const active = t.id === state.activeTrackId ? "active" : "";
        return `
          <div class="fa-list-item ${active}" data-track-id="${t.id}">
            <div class="fa-list-main">
              <div class="fa-list-title">🥾 ${escapeHtml(t.name)}</div>
              <div class="fa-list-sub">${window.FieldAtlasGPX.formatDist(t.totalDistM)} ・ ${t.points.length} 点</div>
            </div>
            <button type="button" class="fa-mini-btn fa-track-del" data-del-id="${t.id}">削除</button>
          </div>
        `;
      })
      .join("");

    list.querySelectorAll(".fa-list-item").forEach((row) => {
      row.addEventListener("click", (e) => {
        if (e.target.closest(".fa-track-del")) return;
        selectActiveTrack(row.dataset.trackId, true);
        closeAllSheets();
        setActiveTab("map");
      });
    });

    list.querySelectorAll(".fa-track-del").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const id = btn.dataset.delId;
        state.tracks = state.tracks.filter((t) => t.id !== id);
        if (state.activeTrackId === id) {
          state.activeTrackId = null;
          state.targetPinId = null;
        }
        await window.FieldAtlasDB.deleteTrack(id);
        forgetVisibility(`track:${id}`);
        renderPinMarkers(); // pins may move to another folder / ピンの入るフォルダが変わることがある
        renderTracksOnMap();
        renderTracksList();
        updateTrackHud();
      });
    });
  }

  function selectActiveTrack(trackId, fit = false) {
    state.activeTrackId = trackId;
    renderTracksOnMap();
    renderTracksList();
    updateTrackHud();

    if (fit) {
      releaseHeldRotation();
      const layer = state.trackLayers.get(trackId);
      if (layer) state.map.fitBounds(layer.getBounds(), { padding: [36, 36] });
    }
  }

  // The return panel uses the track progress, so it is refreshed right after the track panel
  // 帰るの欄は軌跡の進み具合を使うので、軌跡の欄のすぐ後に更新する
  function updateTrackHud() {
    updateTrackHudOnly();
    updateReturnHud();
  }

  function updateTrackHudOnly() {
    const hud = $("track-hud");
    const track = state.tracks.find((t) => t.id === state.activeTrackId);
    if (!track || !track.points || track.points.length === 0) {
      hud.classList.add("hidden");
      return;
    }

    hud.classList.remove("hidden");
    $("hud-track-name").textContent = `${track.reversed ? "⇄ [逆] " : ""}${track.name}`;

    const { formatDist, projectOntoTrack } = window.FieldAtlasGPX;

    if (!state.gpsLatLon) {
      $("hud-along-rem").textContent = `総距離 ${formatDist(track.totalDistM)}`;
      $("hud-off-track").textContent = "現在地待ち (◎)";
      hud.classList.remove("off-track");
      $("hud-alert").classList.add("hidden");
    } else {
      // Keep to the leg we were walking on (out-and-back tracks pass the same place twice)
      // 歩いていた脚のまま続ける（行って帰る軌跡は同じ場所を 2 回通る）
      const progressKey = `${track.id}:${track.reversed ? "r" : "f"}`;
      const prevAlongM = state.trackProgress && state.trackProgress.key === progressKey
        ? state.trackProgress.alongM
        : null;
      const proj = projectOntoTrack(
        state.gpsLatLon.lat,
        state.gpsLatLon.lon,
        track.points,
        !!track.reversed,
        { prevAlongM }
      );
      state.trackProgress = { key: progressKey, alongM: proj.alongM, offTrackM: proj.offTrackM };
      $("hud-along-rem").textContent = `${formatDist(proj.alongM)} / 残 ${formatDist(proj.remainingM)}`;
      $("hud-off-track").textContent = `${Math.round(proj.offTrackM)} m`;

      const isOff = proj.offTrackM > state.alertThresholdM;
      hud.classList.toggle("off-track", isOff);
      $("hud-alert").classList.toggle("hidden", !isOff);
      if (isOff) {
        $("hud-alert").textContent = `⚠️ 軌跡から ${Math.round(proj.offTrackM)} m 離れています（基準 ${state.alertThresholdM} m）`;
      }

      // Remaining along-track distance to target pin / 目的ピンまでの道なり残り距離
      const targetPin = state.pins.find((p) => p.id === state.targetPinId);
      if (targetPin) {
        // The next time the track reaches the pin (on the way back too); behind only if it is never ahead
        // 次にピンの所を通る位置まで（帰り道も含む）。先に無いときだけ「後ろ」
        const pinProj = projectOntoTrack(targetPin.lat, targetPin.lon, track.points, !!track.reversed, {
          aheadOfM: proj.alongM,
        });
        const diff = Math.abs(pinProj.alongM - proj.alongM);
        $("hud-target-text").textContent = pinProj.behind
          ? `🎯 ${targetPin.title} は 道なり約 ${formatDist(diff)} 後ろ`
          : `🎯 ${targetPin.title} まで 道なり約 ${formatDist(diff)}`;
        $("hud-target-row").classList.remove("hidden");
      } else {
        $("hud-target-row").classList.add("hidden");
      }
    }
  }

  // ------------------------------------------------------------------
  // Footprints (while the app is open) / 足あと（アプリを開いている間）
  // ------------------------------------------------------------------
  function addFootprint(lat, lon, accuracy) {
    if (!Number.isFinite(accuracy) || accuracy > FOOTPRINT_MAX_ACC_M) return;
    const now = Date.now();
    const pts = state.footprints;
    const last = pts[pts.length - 1];
    if (last && now - last.t > FOOTPRINT_NEW_OUTING_MS) {
      pts.length = 0; // a new outing / 新しい日の足あと
    } else if (last) {
      const step = Math.max(FOOTPRINT_MIN_STEP_M, Math.min(accuracy, 20));
      if (window.FieldAtlasGPX.haversineM(last.lat, last.lon, lat, lon) < step) return;
    }
    pts.push({ lat, lon, t: now });
    renderFootprints();
    scheduleFootprintSave();
  }

  function scheduleFootprintSave() {
    if (state.footprintSaveTimer) return;
    state.footprintSaveTimer = setTimeout(saveFootprintsNow, FOOTPRINT_SAVE_MS);
  }

  function saveFootprintsNow() {
    clearTimeout(state.footprintSaveTimer);
    state.footprintSaveTimer = 0;
    return window.FieldAtlasDB.setSetting("footprints", state.footprints).catch(() => {});
  }

  function renderFootprints() {
    for (const layer of state.footprintLayers) state.map.removeLayer(layer);
    state.footprintLayers = [];
    const pts = state.footprints;
    if (pts.length >= 2) {
      // Solid where walked with the app open; dotted straight line across a gap (screen off)
      // アプリを開いて歩いた所は実線、画面を消していた間（間があいた所）は点線の直線
      const { haversineM } = window.FieldAtlasGPX;
      const runs = [];
      const gaps = [];
      let run = [[pts[0].lat, pts[0].lon]];
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1];
        const b = pts[i];
        const isGap = b.t - a.t > FOOTPRINT_GAP_MS && haversineM(a.lat, a.lon, b.lat, b.lon) > FOOTPRINT_GAP_M;
        if (isGap) {
          runs.push(run);
          gaps.push([[a.lat, a.lon], [b.lat, b.lon]]);
          run = [[b.lat, b.lon]];
        } else {
          run.push([b.lat, b.lon]);
        }
      }
      runs.push(run);
      for (const r of runs) {
        if (r.length < 2) continue;
        state.footprintLayers.push(
          L.polyline(r, { color: FOOTPRINT_COLOR, weight: 4, opacity: 0.9, interactive: false }).addTo(state.map)
        );
      }
      for (const g of gaps) {
        state.footprintLayers.push(
          L.polyline(g, { color: FOOTPRINT_COLOR, weight: 3, opacity: 0.8, dashArray: "2 8", interactive: false }).addTo(state.map)
        );
      }
    }
    updateFootprintStats();
  }

  function footprintLengthM() {
    const pts = state.footprints;
    return pts.length >= 2 ? window.FieldAtlasGPX.withCumulative(pts)[pts.length - 1].cumM : 0;
  }

  function updateFootprintStats() {
    const el = $("footprints-stats");
    if (!el) return;
    const pts = state.footprints;
    if (pts.length === 0) {
      el.textContent = "まだありません";
      return;
    }
    const d = new Date(pts[0].t);
    const hhmm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
    el.textContent = `${window.FieldAtlasGPX.formatDist(footprintLengthM())}・${pts.length} 点（${hhmm} から）`;
  }

  // ------------------------------------------------------------------
  // Return (to the car / where you started) / 帰る（駐車場・歩き始めへ）
  // ------------------------------------------------------------------
  function findReturnGoal() {
    const { haversineM } = window.FieldAtlasGPX;
    const c = state.map.getCenter();
    const here = state.gpsLatLon || { lat: c.lat, lon: c.lng };

    // 1. The nearest parking pin around here / この辺りでいちばん近い駐車のピン
    let best = null;
    let bestD = Infinity;
    for (const p of state.pins) {
      if (p.pinType !== "parking") continue;
      const d = haversineM(here.lat, here.lon, p.lat, p.lon);
      if (d < bestD) {
        bestD = d;
        best = p;
      }
    }
    if (best && bestD <= RETURN_PIN_RANGE_M) {
      return { kind: "pin", pinId: best.id, lat: best.lat, lon: best.lon, label: `🅿️ ${best.title}` };
    }
    // 2. Where today's footprints start / 今日の足あとの歩き始め
    if (state.footprints.length > 0) {
      const f = state.footprints[0];
      return { kind: "footprint", lat: f.lat, lon: f.lon, label: "👣 今日の歩き始め" };
    }
    // 3. The start of the track being followed / たどっている軌跡の出発点
    const track = state.tracks.find((t) => t.id === state.activeTrackId);
    if (track && track.points && track.points.length > 0) {
      const s = track.reversed ? track.points[track.points.length - 1] : track.points[0];
      return { kind: "track", lat: s.lat, lon: s.lon, label: `🥾 ${track.name} の出発点` };
    }
    return null;
  }

  function returnGoalLatLon() {
    const g = state.returnGoal;
    if (g.kind === "pin") {
      const pin = state.pins.find((p) => p.id === g.pinId);
      if (pin) return { lat: pin.lat, lon: pin.lon };
    }
    return { lat: g.lat, lon: g.lon };
  }

  function toggleReturn() {
    if (state.returnGoal) {
      state.returnGoal = null;
      renderPinMarkers();
      window.FieldAtlasDB.setSetting("returnGoal", null).catch(() => {});
      updateReturnHud();
      showToast("帰るをやめました", 1800);
      return;
    }
    const goal = findReturnGoal();
    if (!goal) {
      showToast("戻り先がありません。駐車場で 🅿️ 駐車 のピンを登録してください", 3500);
      return;
    }
    state.returnGoal = goal;
    renderPinMarkers();
    window.FieldAtlasDB.setSetting("returnGoal", goal).catch(() => {});
    startGpsWatch(false);
    updateReturnHud();
    showToast(`${goal.label} までの距離を出します`, 2200);
  }

  // Distance back along the way you came: the followed track while you are on it, otherwise today's footprints
  // 来た道を戻る距離：たどっている軌跡の上にいればその軌跡、外れていれば今日の足あとで数える
  function returnPathDistance(goal) {
    const { projectOntoTrack, withCumulative } = window.FieldAtlasGPX;
    const track = state.tracks.find((t) => t.id === state.activeTrackId);
    const prog = state.trackProgress;
    if (
      track &&
      prog &&
      prog.key === `${track.id}:${track.reversed ? "r" : "f"}` &&
      prog.offTrackM <= state.alertThresholdM
    ) {
      const gp = projectOntoTrack(goal.lat, goal.lon, track.points, !!track.reversed, { nearestToM: prog.alongM });
      if (gp && gp.offTrackM <= RETURN_NEAR_PATH_M) {
        return { via: "track", m: Math.abs(gp.alongM - prog.alongM) };
      }
    }
    if (state.footprints.length >= 1 && state.gpsLatLon) {
      // Shortest way along the footprints between any place the trail passes you and any place it
      // passes the goal (walking back on the same path, or a detour, does not count twice)
      // 足あとが今いる所を通る位置と、戻り先を通る位置の組で、道なりがいちばん短いもの
      // （同じ道を戻った分や寄り道を二重に数えない）
      const here = state.gpsLatLon;
      const pts = withCumulative([...state.footprints, here]);
      const curPasses = projectOntoTrack(here.lat, here.lon, pts, false).allPasses;
      const goalPasses = projectOntoTrack(goal.lat, goal.lon, pts, false).allPasses.filter(
        (p) => p.offTrackM <= RETURN_NEAR_PATH_M
      );
      let best = Infinity;
      for (const a of curPasses) {
        for (const b of goalPasses) best = Math.min(best, Math.abs(a.alongM - b.alongM));
      }
      if (Number.isFinite(best)) return { via: "footprints", m: best };
    }
    return null;
  }

  function updateReturnHud() {
    const hud = $("return-hud");
    $("btn-return").classList.toggle("active", !!state.returnGoal);
    if (!state.returnGoal) {
      hud.classList.add("hidden");
      return;
    }
    hud.classList.remove("hidden");
    $("return-goal-name").textContent = `${state.returnGoal.label} へ`;

    if (!state.gpsLatLon) {
      $("return-path-label").textContent = "来た道で";
      $("return-path-dist").textContent = "—";
      $("return-straight").textContent = "現在地待ち";
      return;
    }
    const { haversineM, bearingDeg, bearingLabel, formatDist } = window.FieldAtlasGPX;
    const goal = returnGoalLatLon();
    const here = state.gpsLatLon;
    const d = haversineM(here.lat, here.lon, goal.lat, goal.lon);
    $("return-straight").textContent =
      d < 15 ? "すぐ近く" : `${formatDist(d)} ${bearingLabel(bearingDeg(here.lat, here.lon, goal.lat, goal.lon))}`;

    const path = returnPathDistance(goal);
    $("return-path-label").textContent = path
      ? path.via === "track"
        ? "来た道で（軌跡）"
        : "来た道で（足あと）"
      : "来た道で";
    $("return-path-dist").textContent = path ? formatDist(path.m) : "—";
  }

  async function handleGpxFiles(e) {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    if (files.length === 0) return;

    let added = 0;
    for (const file of files) {
      try {
        const text = await file.text();
        const parsed = window.FieldAtlasGPX.parseGpx(text, file.name);
        if (parsed.points.length > 0) {
          const track = {
            id: uid("trk"),
            name: parsed.name,
            fileName: parsed.fileName,
            points: parsed.points,
            totalDistM: parsed.totalDistM,
            reversed: false,
            addedAt: new Date().toISOString(),
          };
          state.tracks.push(track);
          await window.FieldAtlasDB.saveTrack(track);
          state.activeTrackId = track.id;
          added++;
        }
        if (parsed.waypoints.length > 0) {
          for (const w of parsed.waypoints) {
            const pin = {
              id: uid("pin"),
              pinType: PIN_META[w.type] ? w.type : "shooting",
              title: w.name || formatAutoTitle("shooting"),
              memo: w.desc || "",
              lat: w.lat,
              lon: w.lon,
              photoDataUrl: null,
              createdAt: w.time || new Date().toISOString(),
            };
            state.pins.push(pin);
            await window.FieldAtlasDB.savePin(pin);
          }
          renderAllPins();
        }
      } catch (err) {
        showToast(`${file.name}: ${err.message}`);
      }
    }

    if (added > 0) {
      renderPinMarkers(); // pins may move to the new track's folder / ピンの入るフォルダが変わることがある
      renderTracksOnMap();
      renderTracksList();
      selectActiveTrack(state.activeTrackId, true);
      closeAllSheets();
      setActiveTab("map");
      showToast(`GPX 軌跡を ${added} 件読み込みました`);
    }
  }

  // ------------------------------------------------------------------
  // Offline Pre-Cache Sheet & Map Rectangle / 圏外地図の保存範囲四角＆キャッシュ
  // ------------------------------------------------------------------
  function getVisibleUpperBounds() {
    // Adapt rectangle placement to whether the offline sheet is collapsed (mini-bar) or expanded
    // 「地図を広く」折りたたみ時と「設定を開く」展開時で、見えている地図領域に合わせて四角を配置
    const b = state.map.getBounds();
    const n = b.getNorth();
    const s = b.getSouth();
    const w = b.getWest();
    const e = b.getEast();
    const latSpan = n - s;
    const lonSpan = e - w;
    const isCompact = $("offline-sheet").classList.contains("compact");
    if (isCompact) {
      // Same comfortable size (0.38 x 0.72), centered in the expanded map view
      // 四角の大きさは変えず、広くなった画面の中央付近に配置
      return L.latLngBounds(
        [s + latSpan * 0.32, w + lonSpan * 0.14],
        [s + latSpan * 0.70, e - lonSpan * 0.14]
      );
    }
    return L.latLngBounds(
      [s + latSpan * 0.52, w + lonSpan * 0.14],
      [s + latSpan * 0.90, e - lonSpan * 0.14]
    );
  }

  function hideCacheRect() {
    if (state.cacheRect) {
      state.map.removeLayer(state.cacheRect);
      state.cacheRect = null;
    }
    for (const h of state.cacheHandles) {
      state.map.removeLayer(h);
    }
    state.cacheHandles = [];
  }

  function showCacheRect(resetToView = false) {
    if (state.cacheRect && !resetToView) return;
    hideCacheRect();
    releaseHeldRotation();

    const bounds = getVisibleUpperBounds();
    state.cacheRect = L.rectangle(bounds, {
      color: "#38bdf8",
      weight: 2.5,
      dashArray: "6 4",
      fillColor: "#38bdf8",
      fillOpacity: 0.15,
    }).addTo(state.map);

    const handleIcon = L.divIcon({
      className: "fa-rect-handle",
      html: `<div class="fa-rect-handle-dot"></div>`,
      iconSize: [28, 28],
      iconAnchor: [14, 14],
    });

    const moveIcon = L.divIcon({
      className: "fa-rect-move",
      html: `<div class="fa-rect-move-btn" title="ドラッグで四角を移動">✥</div>`,
      iconSize: [34, 34],
      iconAnchor: [17, 17],
    });

    const nw = L.marker(bounds.getNorthWest(), { draggable: true, icon: handleIcon, zIndexOffset: 900 }).addTo(state.map);
    const se = L.marker(bounds.getSouthEast(), { draggable: true, icon: handleIcon, zIndexOffset: 900 }).addTo(state.map);
    const center = L.marker(bounds.getCenter(), { draggable: true, icon: moveIcon, zIndexOffset: 910 }).addTo(state.map);
    let lastCenter = bounds.getCenter();

    const syncFromHandles = () => {
      if (!state.cacheRect) return;
      const nb = L.latLngBounds(nw.getLatLng(), se.getLatLng());
      state.cacheRect.setBounds(nb);
      lastCenter = nb.getCenter();
      center.setLatLng(lastCenter);
      refreshCacheUI();
    };

    const syncFromCenter = () => {
      if (!state.cacheRect) return;
      const cur = center.getLatLng();
      const dLat = cur.lat - lastCenter.lat;
      const dLon = cur.lng - lastCenter.lng;
      lastCenter = cur;

      const nwLL = nw.getLatLng();
      const seLL = se.getLatLng();
      nw.setLatLng([nwLL.lat + dLat, nwLL.lng + dLon]);
      se.setLatLng([seLL.lat + dLat, seLL.lng + dLon]);
      state.cacheRect.setBounds(L.latLngBounds(nw.getLatLng(), se.getLatLng()));
      refreshCacheUI();
    };

    nw.on("drag", syncFromHandles);
    se.on("drag", syncFromHandles);
    center.on("drag", syncFromCenter);
    state.cacheHandles = [nw, se, center];
  }

  async function refreshCacheUI() {
    const { getCacheStats, estimateSizeMB, MAX_BATCH_TILES } = window.FieldAtlasTiles;
    const stats = await getCacheStats();
    $("cache-cap").textContent = String(stats.cap);
    $("cache-stats").textContent = `保存済み：${stats.count.toLocaleString()} / ${stats.cap.toLocaleString()} 枚`;

    const layerKey = $("cache-layer-select").value;
    const targetBounds = state.cacheRect ? state.cacheRect.getBounds() : state.map.getBounds();
    // Until the range is set by hand, keep 2-18 and lower only the top so it fits in one batch
    // 手で変えるまでは 2〜18 を保ち、1 回の上限に収まらない時だけ上の端を下げる
    let autoNote = "";
    if (state.cacheZoomAuto) {
      const r = window.FieldAtlasTiles.autoZoomRange(targetBounds, layerKey);
      $("cache-zmin").value = String(r.zMin);
      $("cache-zmax").value = String(r.zMax);
      if (r.zMax < 18) autoNote = `（上限に収まる ${r.zMax} まで）`;
    }
    const zMin = parseInt($("cache-zmin").value, 10) || 13;
    const zMax = parseInt($("cache-zmax").value, 10) || 15;
    const count = window.FieldAtlasTiles.countTiles(targetBounds, zMin, zMax, layerKey);
    const mb = estimateSizeMB(count, layerKey);
    const over = count > MAX_BATCH_TILES ? `（1回の上限 ${MAX_BATCH_TILES.toLocaleString()} 枚超過）` : "";
    const msg = `選択四角：${count.toLocaleString()} 枚（約 ${mb} MB）${over}${autoNote}`;
    $("cache-estimate").textContent = msg;
    $("cache-estimate-mini").textContent = msg;
  }

  async function startTilePrecache() {
    const layerKey = $("cache-layer-select").value;
    const zMin = parseInt($("cache-zmin").value, 10) || 13;
    const zMax = parseInt($("cache-zmax").value, 10) || 15;
    const targetBounds = state.cacheRect ? state.cacheRect.getBounds() : state.map.getBounds();

    state.cachingAbort = new AbortController();
    $("cache-progress-wrap").classList.remove("hidden");
    $("cache-progress-bar").style.width = "0%";
    $("btn-start-cache").disabled = true;
    $("btn-cancel-cache").classList.remove("hidden");

    try {
      const res = await window.FieldAtlasTiles.precacheArea({
        bounds: targetBounds,
        zMin,
        zMax,
        layerKey,
        signal: state.cachingAbort.signal,
        onProgress: ({ done, total }) => {
          const pct = Math.round((done / total) * 100);
          $("cache-progress-bar").style.width = `${pct}%`;
          const progMsg = `保存中：${done.toLocaleString()} / ${total.toLocaleString()} 枚（${pct}%）`;
          $("cache-estimate").textContent = progMsg;
          $("cache-estimate-mini").textContent = progMsg;
        },
      });
      if (state.cachingAbort.signal.aborted) {
        showToast(`中止しました（保存 ${res.saved} 枚）`);
      } else {
        showToast(`保存 ${res.saved} 枚 / 既存 ${res.skipped} 枚（失敗 ${res.failed}）`);
      }
    } catch (err) {
      showToast(err.message || "地図の保存に失敗しました", 3500);
    } finally {
      state.cachingAbort = null;
      $("btn-start-cache").disabled = false;
      $("btn-cancel-cache").classList.add("hidden");
      setTimeout(() => $("cache-progress-wrap").classList.add("hidden"), 800);
      refreshCacheUI();
    }
  }

  // ------------------------------------------------------------------
  // Event Wiring & Startup / イベント接続と起動
  // ------------------------------------------------------------------
  function bindEvents() {
    window.addEventListener("online", () => {
      updateNetStatus();
      const active = state.baseLayers[state.activeLayerKey];
      if (active) active.redraw();
    });
    window.addEventListener("offline", updateNetStatus);

    $("btn-compass").addEventListener("click", async () => {
      const ok = await enableCompass();
      if (ok) {
        setCompassOverlayVisible(true);
        await setNavMode("heading_up");
      }
    });
    $("btn-compass-overlay").addEventListener("click", () => {
      setCompassOverlayVisible(!state.showCompassOverlay);
    });
    $("btn-credit").addEventListener("click", () => {
      closeAllSheets();
      $("credit-sheet").classList.remove("hidden");
    });

    $("btn-flip-fab").addEventListener("click", () => {
      const isRight = !$("fab-group").classList.contains("right");
      const side = isRight ? "right" : "left";
      applyFabSide(side);
      window.FieldAtlasDB.setSetting("fabSide", side).catch(() => {});
      showToast(isRight ? "ボタンを右側に配置しました" : "ボタンを左側に配置しました", 1800);
    });
    $("btn-zoom-in").addEventListener("click", () => state.map.zoomIn());
    $("btn-zoom-out").addEventListener("click", () => smoothZoomOut());
    $("btn-gps").addEventListener("click", () => {
      setNavMode(state.preferHeadingUp ? "heading_up" : "follow");
    });
    $("btn-heading-mode").addEventListener("click", () => {
      if (state.navMode === "heading_up") {
        state.preferHeadingUp = false;
        setNavMode("follow");
      } else {
        state.preferHeadingUp = true;
        setNavMode("heading_up");
      }
    });
    $("btn-return").addEventListener("click", toggleReturn);
    $("btn-return-end").addEventListener("click", () => {
      if (state.returnGoal) toggleReturn();
    });
    $("btn-footprints-gpx").addEventListener("click", () => {
      const pts = state.footprints;
      if (pts.length < 2) return showToast("書き出す足あとがありません");
      const d = new Date(pts[0].t);
      const pad = (n) => String(n).padStart(2, "0");
      const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      downloadText(
        `field_atlas_footprints_${day}.gpx`,
        window.FieldAtlasGPX.pointsToTrackGpx(`足あと ${day}`, pts),
        "application/gpx+xml"
      );
    });
    $("btn-footprints-clear").addEventListener("click", () => {
      if (state.footprints.length === 0) return;
      if (!window.confirm("今日の足あとを消しますか？")) return;
      state.footprints = [];
      renderFootprints();
      saveFootprintsNow();
      updateReturnHud();
      showToast("足あとを消しました", 1800);
    });
    // iOS may drop the page in the background: save the footprints when it is hidden
    // iOS は裏に回ったページを閉じることがあるので、隠れたときに足あとを保存する
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") saveFootprintsNow();
    });
    window.addEventListener("pagehide", () => saveFootprintsNow());

    $("btn-add-pin-here").addEventListener("click", () => {
      const pt = state.gpsLatLon
        ? { lat: state.gpsLatLon.lat, lon: state.gpsLatLon.lon }
        : { lat: state.map.getCenter().lat, lon: state.map.getCenter().lng };
      openNewPinSheet(pt.lat, pt.lon);
    });

    // Bottom tabs / 下部タブ
    document.querySelectorAll(".fa-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        const name = tab.dataset.tab;
        setActiveTab(name);
        closeAllSheets();
        if (name === "pins") $("pins-sheet").classList.remove("hidden");
        if (name === "tracks") {
          $("tracks-sheet").classList.remove("hidden");
          updateFootprintStats();
        }
        if (name === "offline") {
          state.cacheZoomAuto = true;
          $("offline-sheet").classList.remove("hidden");
          showCacheRect(true);
          refreshCacheUI();
        }
        if (name === "settings") {
          $("settings-sheet").classList.remove("hidden");
        }
      });
    });

    // Close buttons / シート閉じる
    $("btn-close-pin-sheet").addEventListener("click", closeAllSheets);
    $("btn-close-pins-sheet").addEventListener("click", () => {
      closeAllSheets();
      setActiveTab("map");
    });
    $("btn-close-tracks-sheet").addEventListener("click", () => {
      closeAllSheets();
      setActiveTab("map");
    });
    $("btn-close-offline-sheet").addEventListener("click", () => {
      closeAllSheets();
      setActiveTab("map");
    });
    $("btn-close-settings-sheet").addEventListener("click", () => {
      closeAllSheets();
      setActiveTab("map");
    });
    $("btn-close-credit-sheet").addEventListener("click", closeAllSheets);

    // Pin sheet controls / ピン操作
    document.querySelectorAll("#pin-type-row .fa-type-btn").forEach((btn) => {
      btn.addEventListener("click", () => setPinTypeUI(btn.dataset.type));
    });
    $("input-camera").addEventListener("change", handlePhotoSelected);
    $("input-gallery").addEventListener("change", handlePhotoSelected);
    $("btn-remove-photo").addEventListener("click", () => setDraftPhoto(null));
    // Photo in the pin sheet and the full-screen view / ピンの欄の写真と、画面いっぱいの表示
    $("pin-photo-img").addEventListener("click", () => {
      openPhotoViewer(state.draftPhotoDataUrl, $("pin-title-input").value.trim());
    });
    $("photo-viewer").addEventListener("click", closePhotoViewer);
    $("btn-viewer-map").addEventListener("click", (e) => {
      e.stopPropagation();
      showViewerPinOnMap();
    });
    // Day folders / 日ごとのフォルダ
    $("pins-list").addEventListener("click", handleLibraryClick);
    $("btn-show-all").addEventListener("click", () => setAllVisible(true));
    $("btn-hide-all").addEventListener("click", () => setAllVisible(false));
    $("btn-toggle-move").addEventListener("click", togglePinMoveLock);
    $("btn-save-pin").addEventListener("click", saveCurrentPin);
    $("btn-delete-pin").addEventListener("click", deleteCurrentPin);
    $("btn-target-pin").addEventListener("click", () => {
      state.targetPinId = state.editingPinId;
      closeAllSheets();
      renderPinMarkers();
      updateTrackHud();
      showToast("軌跡上の目的地に設定しました");
    });

    // Pins export & import / ピンの GPX・JSON 書き出し・読込
    $("btn-export-gpx").addEventListener("click", () => {
      if (state.pins.length === 0) return showToast("書き出すピンがありません");
      const gpx = window.FieldAtlasGPX.pinsToGpx(state.pins);
      downloadText(`field_atlas_pins_${new Date().toISOString().slice(0, 10)}.gpx`, gpx, "application/gpx+xml");
    });
    $("btn-export-json").addEventListener("click", () => {
      if (state.pins.length === 0) return showToast("書き出すピンがありません");
      downloadText(
        `field_atlas_pins_${new Date().toISOString().slice(0, 10)}.json`,
        JSON.stringify({ schemaVersion: 1, pins: state.pins }, null, 2),
        "application/json"
      );
    });
    $("input-import-json").addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        const arr = Array.isArray(parsed) ? parsed : parsed.pins || [];
        let count = 0;
        for (const p of arr) {
          if (!Number.isFinite(p.lat) || !Number.isFinite(p.lon)) continue;
          const item = {
            id: p.id || uid("pin"),
            pinType: PIN_META[p.pinType] ? p.pinType : "shooting",
            title: p.title || formatAutoTitle(p.pinType),
            memo: p.memo || "",
            lat: p.lat,
            lon: p.lon,
            photoDataUrl: p.photoDataUrl || null,
            createdAt: p.createdAt || new Date().toISOString(),
          };
          if (!state.pins.some((x) => x.id === item.id)) {
            state.pins.push(item);
            await window.FieldAtlasDB.savePin(item);
            count++;
          }
        }
        renderAllPins();
        showToast(`${count} 件のピンを読み込みました`);
      } catch {
        showToast("JSON の読み込みに失敗しました");
      }
    });

    // Track controls / 軌跡操作
    $("input-gpx").addEventListener("change", handleGpxFiles);
    $("btn-reverse-track").addEventListener("click", async () => {
      const t = state.tracks.find((x) => x.id === state.activeTrackId);
      if (!t) return;
      t.reversed = !t.reversed;
      await window.FieldAtlasDB.saveTrack(t);
      updateTrackHud();
    });
    $("btn-stop-track").addEventListener("click", () => {
      state.activeTrackId = null;
      state.targetPinId = null;
      renderPinMarkers();
      renderTracksOnMap();
      renderTracksList();
      updateTrackHud();
    });
    $("btn-clear-target").addEventListener("click", () => {
      state.targetPinId = null;
      renderPinMarkers();
      updateTrackHud();
    });
    $("alert-threshold-input").addEventListener("change", async (e) => {
      const v = Math.max(5, Math.min(500, parseInt(e.target.value, 10) || 30));
      state.alertThresholdM = v;
      e.target.value = String(v);
      await window.FieldAtlasDB.setSetting("alertThresholdM", v);
      updateTrackHud();
    });

    // Offline cache controls / 圏外キャッシュ操作
    const toggleOfflineCompact = (forceCompact = null) => {
      const sheet = $("offline-sheet");
      const compact = forceCompact !== null ? forceCompact : !sheet.classList.contains("compact");
      sheet.classList.toggle("compact", compact);
      $("offline-mini-bar").classList.toggle("hidden", !compact);
      $("btn-toggle-offline-compact").textContent = compact ? "▲ 設定を開く" : "▼ 地図を広く";
      if (compact) {
        // Move the selection rectangle down to the center of the expanded map view
        // 「地図を広く」にした瞬間、範囲の四角を広くなった画面の中央（下寄り）へ移動
        showCacheRect(true);
        refreshCacheUI();
      }
    };
    $("btn-toggle-offline-compact").addEventListener("click", () => toggleOfflineCompact());
    $("btn-fit-cache-rect").addEventListener("click", () => {
      showCacheRect(true);
      refreshCacheUI();
    });
    $("btn-fit-cache-rect-mini").addEventListener("click", () => {
      showCacheRect(true);
      refreshCacheUI();
    });
    $("btn-start-cache-mini").addEventListener("click", startTilePrecache);
    $("cache-layer-select").addEventListener("change", refreshCacheUI);
    const setZoomByHand = () => {
      state.cacheZoomAuto = false;
      refreshCacheUI();
    };
    $("cache-zmin").addEventListener("change", setZoomByHand);
    $("cache-zmax").addEventListener("change", setZoomByHand);
    document.querySelectorAll("[data-zmin][data-zmax]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.cacheZoomAuto = false;
        $("cache-zmin").value = btn.dataset.zmin;
        $("cache-zmax").value = btn.dataset.zmax;
        refreshCacheUI();
      });
    });
    $("btn-start-cache").addEventListener("click", startTilePrecache);
    $("btn-cancel-cache").addEventListener("click", () => {
      if (state.cachingAbort) state.cachingAbort.abort();
    });
    $("btn-clear-cache").addEventListener("click", async () => {
      await window.FieldAtlasTiles.clearTileCache();
      refreshCacheUI();
      showToast("保存済み地図を消去しました");
    });
  }

  function applyFabSide(side) {
    const isRight = side === "right";
    $("fab-group").classList.toggle("right", isRight);
    const btn = $("btn-flip-fab");
    if (btn) {
      btn.textContent = isRight ? "👉 右側（⇄ 反転）" : "👈 左側（⇄ 反転）";
    }
  }

  async function init() {
    updateNetStatus();
    registerSW();
    initMap();
    bindEvents();

    const [pins, tracks, lastView, threshold, showOverlay, fabSide, footprints, returnGoal, visibility] = await Promise.all([
      window.FieldAtlasDB.listPins(),
      window.FieldAtlasDB.listTracks(),
      window.FieldAtlasDB.getSetting("lastView", null),
      window.FieldAtlasDB.getSetting("alertThresholdM", 30),
      window.FieldAtlasDB.getSetting("showCompassOverlay", false),
      window.FieldAtlasDB.getSetting("fabSide", "left"),
      window.FieldAtlasDB.getSetting("footprints", []),
      window.FieldAtlasDB.getSetting("returnGoal", null),
      window.FieldAtlasDB.getSetting("visibility", null),
    ]);

    state.pins = pins;
    state.tracks = tracks;
    state.footprints = Array.isArray(footprints) ? footprints : [];
    state.returnGoal = returnGoal;
    state.hiddenItems = new Set(visibility?.items || []);
    state.hiddenFolders = new Set(visibility?.folders || []);
    state.alertThresholdM = threshold;
    state.showCompassOverlay = !!showOverlay;
    $("alert-threshold-input").value = String(threshold);
    applyFabSide(fabSide);
    updateCompassOverlay();

    if (lastView && Number.isFinite(lastView.lat) && Number.isFinite(lastView.lon)) {
      state.map.setView([lastView.lat, lastView.lon], lastView.zoom || 12);
    }

    renderAllPins();
    renderTracksOnMap();
    renderTracksList();
    renderFootprints();
    updateReturnHud();

    // Start the GPS watch on launch and center on the current location (asks for permission if not
    // yet decided; skipped only when denied). 起動時に現在地の監視を始めて真ん中に出す
    // （未決定なら許可を尋ねる。拒否されているときだけ始めない）
    if (navigator.permissions && navigator.permissions.query) {
      navigator.permissions
        .query({ name: "geolocation" })
        .then((res) => {
          if (res.state !== "denied") startStartupCentering();
        })
        .catch(() => startStartupCentering());
    } else {
      startStartupCentering();
    }
  }

  function startStartupCentering() {
    state.startupCenterUntil = Date.now() + 12000;
    state.startupBestAcc = null;
    startGpsWatch(false);
  }

  init();
})();
