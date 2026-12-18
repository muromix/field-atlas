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
   * Project a point (lat, lon) onto the nearest segment of a track.
   * Uses local equirectangular approximation for accurate segment projection.
   * 現在地またはピン座標を軌跡の線分へ射影し、道なり距離・軌跡からの距離を算出。
   */
  function projectOntoTrack(lat, lon, points, reversed = false) {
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

    let bestDistSq = Infinity;
    let bestAlongM = 0;
    let bestLat = points[0].lat;
    let bestLon = points[0].lon;
    let bestIdx = 0;

    for (let i = 0; i < points.length - 1; i++) {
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

      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        bestLat = a.lat + t * (b.lat - a.lat);
        bestLon = a.lon + t * (b.lon - a.lon);
        const segLenM = (b.cumM || 0) - (a.cumM || 0);
        bestAlongM = (a.cumM || 0) + t * segLenM;
        bestIdx = i;
      }
    }

    const offTrackM = haversineM(lat, lon, bestLat, bestLon);
    const alongM = reversed ? Math.max(0, totalM - bestAlongM) : bestAlongM;
    const remainingM = Math.max(0, totalM - alongM);

    return {
      offTrackM,
      alongM,
      remainingM,
      totalM,
      nearestLat: bestLat,
      nearestLon: bestLon,
      index: bestIdx,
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

  window.FieldAtlasGPX = {
    haversineM,
    bearingDeg,
    bearingLabel,
    formatDist,
    parseGpx,
    projectOntoTrack,
    pinsToGpx,
  };
})();
