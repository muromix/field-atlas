/* Field Atlas Day Folders (pure functions, no DOM)
 * 日ごとのフォルダ分け（画面に触らない計算だけ）
 */

(() => {
  "use strict";

  const PLACES_KEY = "places"; // parking / trailhead: used on other days too / 駐車・入口：別の日にも使う場所
  const NO_DATE_KEY = "nodate";
  const PLACE_TYPES = new Set(["parking", "trailhead"]);
  const WEEKDAYS = "日月火水木金土";

  const trackTimes = new WeakMap(); // track -> { start, end } | null

  function toMs(text) {
    const ms = text ? Date.parse(text) : NaN;
    return Number.isFinite(ms) ? ms : null;
  }

  function trackRange(track) {
    if (trackTimes.has(track)) return trackTimes.get(track);
    const times = (track.points || []).map((p) => toMs(p.time)).filter((ms) => ms != null);
    const range = times.length ? { start: times[0], end: times[times.length - 1] } : null;
    trackTimes.set(track, range);
    return range;
  }

  function dayKey(ms) {
    if (ms == null) return NO_DATE_KEY;
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function trackFolderKey(track) {
    return dayKey(trackRange(track)?.start ?? null);
  }

  // A pin taken while a track was recorded goes with that track, even past midnight
  // 軌跡の記録中のピンは、日付をまたいでもその軌跡と同じフォルダに入れる
  function pinFolderKey(pin, tracks) {
    if (PLACE_TYPES.has(pin.pinType)) return PLACES_KEY;
    const ms = toMs(pin.createdAt);
    if (ms == null) return NO_DATE_KEY;
    const track = tracks.find((t) => {
      const r = trackRange(t);
      return r && ms >= r.start && ms <= r.end;
    });
    return track ? trackFolderKey(track) : dayKey(ms);
  }

  function folderLabel(key, now = new Date()) {
    if (key === PLACES_KEY) return "いつも使う場所";
    if (key === NO_DATE_KEY) return "日付なし";
    const [y, m, d] = key.split("-").map(Number);
    const year = y === now.getFullYear() ? "" : `${y}/`;
    return `${year}${m}/${d}（${WEEKDAYS[new Date(y, m - 1, d).getDay()]}）`;
  }

  // Newest day first, then "no date", then the places / 新しい日から。日付なしと場所は最後
  function buildFolders(pins, tracks) {
    const map = new Map();
    const folder = (key) => {
      if (!map.has(key)) map.set(key, { key, label: folderLabel(key), tracks: [], pins: [] });
      return map.get(key);
    };
    for (const t of tracks) folder(trackFolderKey(t)).tracks.push(t);
    for (const p of pins) folder(pinFolderKey(p, tracks)).pins.push(p);

    const rank = (key) => (key === PLACES_KEY ? 2 : key === NO_DATE_KEY ? 1 : 0);
    const folders = [...map.values()].sort(
      (a, b) => rank(a.key) - rank(b.key) || b.key.localeCompare(a.key)
    );
    for (const f of folders) {
      f.tracks.sort((a, b) => (trackRange(a)?.start ?? 0) - (trackRange(b)?.start ?? 0));
      f.pins.sort((a, b) => (toMs(a.createdAt) ?? 0) - (toMs(b.createdAt) ?? 0));
    }
    return folders;
  }

  window.FieldAtlasLibrary = {
    PLACES_KEY,
    NO_DATE_KEY,
    toMs,
    trackRange,
    trackFolderKey,
    pinFolderKey,
    folderLabel,
    buildFolders,
  };
})();
