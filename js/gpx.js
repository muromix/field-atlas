/* Field Atlas Client-Side GPX Parser, Track Follower & Exporter
 * クライアント完結 GPX 解析・軌跡追従計算・ウェイポイント/JSON 書き出し
 */

(() => {
  "use strict";

  const R_EARTH = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;

  function haversineM(lat1, lon1, lat2, lon2) {
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 2 * R_EARTH * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function bearingDeg(lat1, lon1, lat2, lon2) {
    const y = Math.sin(toRad(lon2 - lon1)) * Math.cos(toRad(lat2));
    const x =
      Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
      Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lon2 - lon1));
    return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  }

  function bearingLabel(deg) {
    const dirs = ["北", "北東", "東", "南東", "南", "南西", "西", "北西"];
    return dirs[Math.round((((deg % 360) + 360) % 360) / 45) % 8];
  }

  function formatDist(m) {
    if (!Number.isFinite(m)) return "—";
    if (m < 1000) return `${Math.round(m)} m`;
    return `${(m / 1000).toFixed(2)} km`;
  }

  /**
   * Parse GPX 1.0/1.1 XML string (supports Apple Watch lon/lat attribute order).
   * GPX 1.0/1.1 XML を解析（Apple Watch 等の lon・lat 逆順属性にも対応）。
   */
  function parseGpx(xmlText, fileName = "track.gpx") {
    const doc = new DOMParser().parseFromString(xmlText, "application/xml");
    const parseErr = doc.querySelector("parsererror");
    if (parseErr) {
      throw new Error("GPX XML の形式を読み取れませんでした");
    }

    const rawName =
      doc.querySelector("trk > name")?.textContent?.trim() ||
      doc.querySelector("metadata > name")?.textContent?.trim() ||
      fileName.replace(/\.gpx$/i, "");

    let ptEls = Array.from(doc.querySelectorAll("trkpt"));
    if (ptEls.length === 0) {
      ptEls = Array.from(doc.querySelectorAll("rtept"));
    }

    const points = [];
    let cumM = 0;
    let prev = null;

    for (const el of ptEls) {
      const lat = parseFloat(el.getAttribute("lat"));
      const lon = parseFloat(el.getAttribute("lon"));
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;

      const eleText = el.querySelector("ele")?.textContent;
      const ele = eleText != null ? parseFloat(eleText) : null;
      const timeText = el.querySelector("time")?.textContent?.trim() || null;

      if (prev) {
        cumM += haversineM(prev.lat, prev.lon, lat, lon);
      }
      const pt = {
        lat,
        lon,
        ele: Number.isFinite(ele) ? ele : null,
        time: timeText,
        cumM,
      };
      points.push(pt);
      prev = pt;
    }

    // Also extract waypoints (<wpt>) if present / ウェイポイントがあれば抽出
    const waypoints = Array.from(doc.querySelectorAll("wpt"))
      .map((el) => {
        const lat = parseFloat(el.getAttribute("lat"));
        const lon = parseFloat(el.getAttribute("lon"));
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
        return {
          lat,
          lon,
          name: el.querySelector("name")?.textContent?.trim() || "",
          desc: el.querySelector("desc")?.textContent?.trim() || "",
          type: el.querySelector("type")?.textContent?.trim() || "",
          time: el.querySelector("time")?.textContent?.trim() || null,
        };
      })
      .filter(Boolean);

    if (points.length === 0 && waypoints.length === 0) {
      throw new Error("GPX 内に軌跡点（trkpt/rtept）もウェイポイント（wpt）も見つかりません");
    }

    return {
      name: rawName,
      fileName,
      points,
      waypoints,
      totalDistM: cumM,
      startTime: points[0]?.time || null,
      endTime: points[points.length - 1]?.time || null,
    };
  }

  /**
   * Project a point (lat, lon) onto a track.
   * Uses local equirectangular approximation for accurate segment projection.
   * 現在地またはピン座標を軌跡の線分へ射影し、道なり距離・軌跡からの距離を算出。
   *
   * A track can pass the same place more than once (out and back on the same path, loops).
   * Every place where the track comes closest to the point, within PASS_TOLERANCE_M of the nearest
   * distance, is a "pass"; the pass is then chosen by opts:
   * - prevAlongM: the pass closest to the last known along distance (keeps walking on the same leg;
   *               going backwards counts double)
   * - nearestToM: the pass closest to this along distance, ahead or behind (behind: true if behind)
   * - aheadOfM:   the first pass at or after this along distance (a pin still ahead of you);
   *               if none is ahead, the last pass before it (behind: true)
   * - neither:    the earliest pass (you start from the beginning of the track)
   * 同じ道を行って帰る軌跡などは同じ場所を何度も通る。軌跡がその点にいちばん近づく所のうち、
   * いちばん近い距離から PASS_TOLERANCE_M 以内のものをそれぞれ「通過」とみなし、opts で選ぶ：
   * - prevAlongM: 前回の道なり距離にいちばん近い通過（同じ脚を歩き続ける。戻る向きは 2 倍に数える）
   * - nearestToM: 前後どちらでもその距離にいちばん近い通過（後ろなら behind: true）
   * - aheadOfM:   その距離以降で最初の通過（まだ先にあるピン）。先に無ければ手前の最後の通過（behind: true）
   * - どちらも無し: いちばん最初の通過（軌跡の始めから歩き出す）
   */
  const PASS_TOLERANCE_M = 25;

  function projectOntoTrack(lat, lon, points, reversed = false, opts = {}) {
    if (!points || points.length === 0) return null;
    const totalM = points[points.length - 1].cumM || 0;

    if (points.length === 1) {
      const d = haversineM(lat, lon, points[0].lat, points[0].lon);
      return {
        offTrackM: d,
        alongM: 0,
        remainingM: 0,
        totalM: 0,
        nearestLat: points[0].lat,
        nearestLon: points[0].lon,
        index: 0,
      };
    }

    const cosLat = Math.cos(toRad(lat));
    const mPerDegLat = 111320;
    const mPerDegLon = 111320 * Math.max(0.1, cosLat);

    const nSeg = points.length - 1;
    const segDist = new Float64Array(nSeg);
    const segT = new Float64Array(nSeg);
    let bestDistSq = Infinity;

    for (let i = 0; i < nSeg; i++) {
      const a = points[i];
      const b = points[i + 1];

      const ax = (a.lon - lon) * mPerDegLon;
      const ay = (a.lat - lat) * mPerDegLat;
      const bx = (b.lon - lon) * mPerDegLon;
      const by = (b.lat - lat) * mPerDegLat;

      const dx = bx - ax;
      const dy = by - ay;
      const lenSq = dx * dx + dy * dy;

      let t = 0;
      if (lenSq > 1e-6) {
        t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq));
      }

      const px = ax + t * dx;
      const py = ay + t * dy;
      const distSq = px * px + py * py;
      segDist[i] = Math.sqrt(distSq);
      segT[i] = t;
      if (distSq < bestDistSq) bestDistSq = distSq;
    }

    // Passes: every place where the track comes closest to the point (a local minimum of the
    // distance along the track) within the tolerance. Near the far end of an out-and-back track the
    // two legs run together, but each leg still has its own closest place.
    // 通過：軌跡に沿って距離がいちばん近くなる所（距離の谷）のうち、しきい値以内のもの。
    // 行って帰る軌跡の端の近くでは行きと帰りがつながって見えるが、谷はそれぞれの脚に別にできる
    const limit = Math.sqrt(bestDistSq) + PASS_TOLERANCE_M;
    const passes = [];
    for (let i = 0; i < nSeg; i++) {
      if (segDist[i] > limit) continue;
      if (i > 0 && segDist[i - 1] < segDist[i]) continue;
      if (i < nSeg - 1 && segDist[i + 1] < segDist[i]) continue;
      // a flat stretch (equal distances) counts once / 同じ距離が続く所は 1 つに
      if (i > 0 && segDist[i - 1] === segDist[i] && passes.length && passes[passes.length - 1].idx === i - 1) continue;
      passes.push({ idx: i });
    }
    for (const p of passes) {
      const a = points[p.idx];
      const b = points[p.idx + 1];
      const t = segT[p.idx];
      const raw = (a.cumM || 0) + t * ((b.cumM || 0) - (a.cumM || 0));
      p.alongM = reversed ? Math.max(0, totalM - raw) : raw;
      p.lat = a.lat + t * (b.lat - a.lat);
      p.lon = a.lon + t * (b.lon - a.lon);
    }

    let pick = null;
    let behind = false;
    if (Number.isFinite(opts.prevAlongM)) {
      // Going backwards along the track counts double, so at the far end of an out-and-back track
      // (both legs equally close) the walk continues onto the way back
      // 軌跡を逆に戻る向きは 2 倍に数える → 行って帰る軌跡の折り返し（行きと帰りが同じ近さ）で帰り道に乗る
      const cost = (p) => (p.alongM >= opts.prevAlongM ? p.alongM - opts.prevAlongM : 2 * (opts.prevAlongM - p.alongM));
      for (const p of passes) {
        if (!pick || cost(p) < cost(pick)) pick = p;
      }
    } else if (Number.isFinite(opts.nearestToM)) {
      // Closest along the track in either direction (going back to the car: the way you came)
      // 前後どちらでも道なりでいちばん近い通過（車へ戻る＝来た道を戻る）
      for (const p of passes) {
        if (!pick || Math.abs(p.alongM - opts.nearestToM) < Math.abs(pick.alongM - opts.nearestToM)) pick = p;
      }
      behind = pick.alongM < opts.nearestToM;
    } else if (Number.isFinite(opts.aheadOfM)) {
      for (const p of passes) {
        if (p.alongM >= opts.aheadOfM - 1 && (!pick || p.alongM < pick.alongM)) pick = p;
      }
      if (!pick) {
        behind = true;
        for (const p of passes) {
          if (!pick || p.alongM > pick.alongM) pick = p;
        }
      }
    } else {
      for (const p of passes) {
        if (!pick || p.alongM < pick.alongM) pick = p;
      }
    }

    const offTrackM = haversineM(lat, lon, pick.lat, pick.lon);
    const alongM = pick.alongM;
    const remainingM = Math.max(0, totalM - alongM);

    return {
      offTrackM,
      alongM,
      remainingM,
      totalM,
      nearestLat: pick.lat,
      nearestLon: pick.lon,
      index: pick.idx,
      allPasses: passes.map((p) => ({
        alongM: p.alongM,
        offTrackM: haversineM(lat, lon, p.lat, p.lon),
      })),
      behind,
    };
  }

  function escapeXml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }

  /**
   * Export pins as standard GPX 1.1 waypoints for PC Field_Atlas / LrC.
   * ピン一覧を PC 版 Field_Atlas 等で読める GPX 1.1 ウェイポイント形式で出力。
   */
  function pinsToGpx(pins) {
    const now = new Date().toISOString();
    const wpts = pins
      .map((p) => {
        const lines = [
          `  <wpt lat="${p.lat.toFixed(7)}" lon="${p.lon.toFixed(7)}">`,
          `    <time>${escapeXml(p.createdAt || now)}</time>`,
          `    <name>${escapeXml(p.title || p.pinType || "pin")}</name>`,
        ];
        if (p.memo) {
          lines.push(`    <desc>${escapeXml(p.memo)}</desc>`);
        }
        lines.push(`    <type>${escapeXml(p.pinType || "shooting")}</type>`);
        lines.push("  </wpt>");
        return lines.join("\n");
      })
      .join("\n");

    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<gpx version="1.1" creator="Field_Atlas_Browser" xmlns="http://www.topografix.com/GPX/1/1">',
      "  <metadata>",
      `    <time>${now}</time>`,
      "  </metadata>",
      wpts,
      "</gpx>",
      "",
    ].join("\n");
  }

  /**
   * Points [{lat, lon, t?}] -> same points with cumulative distance (cumM) for projectOntoTrack.
   * 点の並びに道なりの累積距離（cumM）を付ける（projectOntoTrack 用）。
   */
  function withCumulative(points) {
    let cum = 0;
    return points.map((p, i) => {
      if (i > 0) cum += haversineM(points[i - 1].lat, points[i - 1].lon, p.lat, p.lon);
      return { lat: p.lat, lon: p.lon, cumM: cum };
    });
  }

  /**
   * Footprints [{lat, lon, t (ms)}] as a GPX 1.1 track.
   * 足あと（時刻はミリ秒）を GPX 1.1 の軌跡として書き出す。
   */
  function pointsToTrackGpx(name, points) {
    const trkpts = points
      .map((p) => {
        const time = Number.isFinite(p.t) ? `<time>${new Date(p.t).toISOString()}</time>` : "";
        return `      <trkpt lat="${p.lat.toFixed(7)}" lon="${p.lon.toFixed(7)}">${time}</trkpt>`;
      })
      .join("\n");
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<gpx version="1.1" creator="Field_Atlas_Browser" xmlns="http://www.topografix.com/GPX/1/1">',
      "  <trk>",
      `    <name>${escapeXml(name)}</name>`,
      "    <trkseg>",
      trkpts,
      "    </trkseg>",
      "  </trk>",
      "</gpx>",
      "",
    ].join("\n");
  }

  window.FieldAtlasGPX = {
    haversineM,
    bearingDeg,
    bearingLabel,
    formatDist,
    parseGpx,
    projectOntoTrack,
    pinsToGpx,
    withCumulative,
    pointsToTrackGpx,
  };
})();
