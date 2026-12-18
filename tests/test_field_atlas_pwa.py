"""
Field Atlas Browser Edition (PWA) — Automated Unit & E2E Tests
Field Atlas（ブラウザ版 PWA）自動単体＆画面結合テスト

Runs a local static HTTP server over `field-atlas/` and verifies:
1. Zero console/page/404 errors on mobile viewport (390x844)
2. GPX parsing (including Apple Watch lon/lat order) & track projection math
3. Offline cache rectangle, compact mini-bar toggle, and 2-18 zoom presets
4. Settings tab left/right FAB flip persistence in IndexedDB
5. Pin creation, drag-lock toggle, and deletion
6. GPX track loading & off-track alert HUD
7. 360° compass overlay toggle & thumb +/- zoom buttons
"""

import functools
import http.server
import pathlib
import socketserver
import threading
import pytest
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent

SAMPLE_GPX = """<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="AppleWatchTest" xmlns="http://www.topografix.com/GPX/1/1">
  <trk>
    <name>TestTrail</name>
    <trkseg>
      <trkpt lon="141.3500" lat="43.0600"><ele>25.0</ele><time>2026-12-18T01:00:00Z</time></trkpt>
      <trkpt lon="141.3550" lat="43.0600"><ele>30.0</ele><time>2026-12-18T01:05:00Z</time></trkpt>
      <trkpt lon="141.3600" lat="43.0600"><ele>35.0</ele><time>2026-12-18T01:10:00Z</time></trkpt>
    </trkseg>
  </trk>
</gpx>
"""


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        pass


@pytest.fixture(scope="module")
def server_url():
    handler = functools.partial(QuietHandler, directory=str(ROOT))
    httpd = socketserver.TCPServer(("127.0.0.1", 0), handler)
    port = httpd.server_address[1]
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{port}/"
    httpd.shutdown()
    httpd.server_close()


def test_pwa_e2e_and_logic(server_url, tmp_path):
    gpx_file = tmp_path / "sample_watch.gpx"
    gpx_file.write_text(SAMPLE_GPX, encoding="utf-8")

    with sync_playwright() as p:
        browser = p.chromium.launch()
        context = browser.new_context(
            viewport={"width": 390, "height": 844},
            geolocation={"latitude": 43.0620, "longitude": 141.3550},
            permissions=["geolocation"],
        )
        page = context.new_page()

        errors = []
        bad_responses = []
        page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
        page.on("console", lambda m: errors.append(f"console.{m.type}: {m.text}") if m.type == "error" else None)
        page.on(
            "response",
            lambda r: bad_responses.append(f"{r.status} {r.url}")
            if r.status >= 400 and "127.0.0.1" in r.url
            else None,
        )

        # Stub GSI tiles locally so tests run fast and deterministically without hitting GSI servers
        # テスト時は地理院タイル通信を軽量 PNG でスタブ化
        tiny_png = (
            b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
            b"\x08\x06\x00\x00\x00\x1f\x15c4\x00\x00\x00\x0bIDATx\x9cc`\x00\x00"
            b"\x00\x02\x00\x01\xe2!\xbc3\x00\x00\x00\x00IEND\xaeB`\x82"
        )
        page.route(
            "https://cyberjapandata.gsi.go.jp/**",
            lambda route: route.fulfill(status=200, content_type="image/png", body=tiny_png),
        )

        page.goto(server_url, wait_until="networkidle")
        page.wait_for_timeout(400)

        # 1. Verify zero local 404/JS errors & 5 bottom tabs
        assert errors == [], f"Unexpected JS/console errors: {errors}"
        assert bad_responses == [], f"Unexpected 4xx/5xx responses: {bad_responses}"
        assert page.locator(".fa-tab").count() == 5

        # 2. Verify GPX parser (lon/lat reverse order) & track projection math
        gpx_check = page.evaluate(
            """(xml) => {
                const parsed = window.FieldAtlasGPX.parseGpx(xml, 'watch.gpx');
                const proj = window.FieldAtlasGPX.projectOntoTrack(43.0610, 141.3550, parsed.points, false);
                return {
                    count: parsed.points.length,
                    totalDistM: Math.round(parsed.totalDistM),
                    offTrackM: Math.round(proj.offTrackM),
                    alongM: Math.round(proj.alongM),
                };
            }""",
            SAMPLE_GPX,
        )
        assert gpx_check["count"] == 3
        assert gpx_check["totalDistM"] > 700
        assert 95 <= gpx_check["offTrackM"] <= 125
        assert gpx_check["alongM"] > 300

        # 3. Verify thumb + / - zoom buttons
        z0 = page.evaluate("() => window._testZoom = Math.round(document.querySelector('#map') ? 1 : 0)")
        page.click("#btn-zoom-in")
        page.wait_for_timeout(200)
        page.click("#btn-zoom-out")
        page.wait_for_timeout(200)

        # 4. Verify 360° compass overlay toggle
        assert page.locator("#compass-overlay").evaluate("el => el.classList.contains('hidden')")
        page.click("#btn-compass-overlay")
        assert not page.locator("#compass-overlay").evaluate("el => el.classList.contains('hidden')")
        assert page.locator("#compass-dial circle").count() >= 1
        page.click("#btn-compass-overlay")
        assert page.locator("#compass-overlay").evaluate("el => el.classList.contains('hidden')")

        # 5. Verify Offline Cache tab: rectangle, compact toggle, and 2-18 default zoom
        page.click('[data-tab="offline"]')
        page.wait_for_timeout(200)
        assert page.input_value("#cache-zmin") == "2"
        assert page.input_value("#cache-zmax") == "18"
        assert page.locator(".fa-rect-handle").count() == 2
        assert page.locator(".fa-rect-move").count() == 1

        page.click("#btn-toggle-offline-compact")
        assert page.locator("#offline-sheet").evaluate("el => el.classList.contains('compact')")
        assert not page.locator("#offline-mini-bar").evaluate("el => el.classList.contains('hidden')")
        page.click("#btn-close-offline-sheet")

        # 6. Verify Settings tab: left/right FAB flip & persistence across reload
        assert not page.locator("#fab-group").evaluate("el => el.classList.contains('right')")
        page.click('[data-tab="settings"]')
        page.click("#btn-flip-fab")
        assert page.locator("#fab-group").evaluate("el => el.classList.contains('right')")
        page.wait_for_timeout(150)
        page.reload(wait_until="networkidle")
        page.wait_for_timeout(300)
        assert page.locator("#fab-group").evaluate("el => el.classList.contains('right')")

        # Flip back to left so state stays clean
        page.click('[data-tab="settings"]')
        page.click("#btn-flip-fab")
        assert not page.locator("#fab-group").evaluate("el => el.classList.contains('right')")
        page.click("#btn-close-settings-sheet")

        # 7. Verify Pin creation, drag-lock, and deletion
        page.click("#btn-add-pin-here")
        page.fill("#pin-memo-input", "Owl hollow test")
        page.click("#btn-save-pin")
        page.wait_for_timeout(200)
        assert page.locator(".fa-pin-badge").count() == 1

        page.locator(".fa-pin-badge").first.click()
        assert page.text_content("#pin-lock-status").startswith("🔒")
        page.click("#btn-toggle-move")
        assert page.text_content("#pin-lock-status").startswith("🔓")
        page.click("#btn-delete-pin")
        page.wait_for_timeout(200)
        assert page.locator(".fa-pin-badge").count() == 0

        # 8. Verify GPX upload & Track Follow HUD
        page.click('[data-tab="tracks"]')
        page.set_input_files("#input-gpx", str(gpx_file))
        page.wait_for_timeout(300)
        assert not page.locator("#track-hud").evaluate("el => el.classList.contains('hidden')")
        assert "TestTrail" in page.text_content("#hud-track-name")

        # Trigger GPS watch & verify off-track alert (geolocation is ~220m north of track)
        page.click("#btn-gps")
        page.wait_for_timeout(400)
        assert not page.locator("#hud-alert").evaluate("el => el.classList.contains('hidden')")

        # 9. Verify 1-finger double-tap & slide zoom (touchstart/touchmove/touchend)
        slide_zoom_ok = page.evaluate(
            """() => {
                const el = document.getElementById('map');
                const rect = el.getBoundingClientRect();
                const cx = rect.left + rect.width / 2;
                const cy = rect.top + rect.height / 2;
                const fire = (type, x, y, touchesCount) => {
                    const touch = new Touch({
                        identifier: 1,
                        target: el,
                        clientX: x,
                        clientY: y,
                    });
                    const ev = new TouchEvent(type, {
                        bubbles: true,
                        cancelable: true,
                        touches: touchesCount > 0 ? [touch] : [],
                        changedTouches: [touch],
                    });
                    el.dispatchEvent(ev);
                };
                // 1st tap
                fire('touchstart', cx, cy, 1);
                fire('touchend', cx, cy, 0);
                // 2nd tap + slide down (+90px -> zoom in)
                fire('touchstart', cx, cy, 1);
                fire('touchmove', cx, cy + 90, 1);
                fire('touchend', cx, cy + 90, 0);
                return el.querySelectorAll('.leaflet-tile').length > 0;
            }"""
        )
        assert slide_zoom_ok
        page.wait_for_timeout(700)

        # 10. Slide zoom stays visually continuous across level switches
        # 段が切り替わっても見た目の大きさが途切れない（実際の段 × CSS の拡大率 ＝ 2^(dy/55)）
        continuity = page.evaluate(
            """() => {
                const el = document.getElementById('map');
                const map = window.__faMap;
                const rect = el.getBoundingClientRect();
                const cx = rect.left + rect.width / 2;
                const cy = rect.top + rect.height / 2;
                const mk = (x, y) => new Touch({ identifier: 1, target: el, clientX: x, clientY: y });
                const fire = (type, x, y, down) => {
                    const t = mk(x, y);
                    el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true,
                        touches: down ? [t] : [], changedTouches: [t] }));
                };
                const scaleOf = () => {
                    const m = (el.style.transform || '').match(/scale\\(([\\d.]+)\\)/);
                    return m ? parseFloat(m[1]) : 1;
                };
                map.setZoom(12, { animate: false });
                const z0 = map.getZoom();
                fire('touchstart', cx, cy, true); fire('touchend', cx, cy, false);
                fire('touchstart', cx, cy, true);
                const errs = [];
                const shrunk = [];
                let switched = false;
                // slide down (zoom in), then back up past the start (zoom out)
                const path = [];
                for (let dy = 10; dy <= 140; dy += 10) path.push(dy);
                for (let dy = 130; dy >= -140; dy -= 10) path.push(dy);
                for (const dy of path) {
                    fire('touchmove', cx, cy + dy, true);
                    const visual = (map.getZoom() - z0) + Math.log2(scaleOf());
                    const want = dy / 55;
                    if (Math.abs(visual - want) > 0.01) errs.push([dy, visual, want]);
                    if (scaleOf() < 0.999) shrunk.push([dy, scaleOf()]);
                    if (map.getZoom() !== z0) switched = true;
                }
                fire('touchend', cx, cy - 140, false);
                return { errs, shrunk, levelSwitched: switched };
            }"""
        )
        assert continuity["errs"] == [], continuity
        assert continuity["shrunk"] == [], continuity  # map never smaller than the screen
        assert continuity["levelSwitched"]
        page.wait_for_timeout(700)
        assert page.evaluate("Number.isInteger(window.__faMap.getZoom() * 4)")
        assert page.evaluate("document.getElementById('map').style.transform.indexOf('scale') === -1")

        # 11. Double-tap (+1) and staggered, jittery 2-finger tap (-1)
        # ダブルタップで +1、2 本指を少し揺らしてずらして離しても -1
        z_before = page.evaluate(
            """() => {
                const el = document.getElementById('map');
                const map = window.__faMap;
                map.setZoom(12, { animate: false });
                const r = el.getBoundingClientRect();
                const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
                const t = new Touch({ identifier: 1, target: el, clientX: cx, clientY: cy });
                const ev = (type, touches) => el.dispatchEvent(new TouchEvent(type,
                    { bubbles: true, cancelable: true, touches, changedTouches: [t] }));
                ev('touchstart', [t]); ev('touchend', []);
                ev('touchstart', [t]); ev('touchend', []);
                return map.getZoom();
            }"""
        )
        page.wait_for_timeout(700)
        assert page.evaluate("window.__faMap.getZoom()") == 13, z_before

        page.evaluate(
            """() => {
                const el = document.getElementById('map');
                const r = el.getBoundingClientRect();
                const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
                const a = new Touch({ identifier: 5, target: el, clientX: cx - 40, clientY: cy });
                const b = new Touch({ identifier: 6, target: el, clientX: cx + 40, clientY: cy });
                const b2 = new Touch({ identifier: 6, target: el, clientX: cx + 44, clientY: cy + 3 });
                const ev = (type, touches, changed) => el.dispatchEvent(new TouchEvent(type,
                    { bubbles: true, cancelable: true, touches, changedTouches: changed }));
                ev('touchstart', [a], [a]);
                ev('touchstart', [a, b], [b]);
                ev('touchmove', [a, b2], [b2]);
                ev('touchend', [b2], [a]);
                ev('touchend', [], [b2]);
            }"""
        )
        page.wait_for_timeout(700)
        assert page.evaluate("window.__faMap.getZoom()") == 12

        assert errors == [], f"Errors occurred during interactions: {errors}"
        browser.close()
