"""
Day folders in the pin tab: grouping by day, and showing / hiding on the map.
「ピン」タブの日ごとのフォルダ：日でまとめること、地図に出す・隠すこと。
"""

import base64
import json

import pytest
from playwright.sync_api import sync_playwright

from test_field_atlas_pwa import server_url  # noqa: F401  (fixture)

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
)
PHOTO = "data:image/png;base64," + base64.b64encode(PNG).decode()


def pin(pid, when, kind="bird", photo=PHOTO, lat=43.06):
    return {"id": pid, "pinType": kind, "title": pid, "lat": lat, "lon": 141.35,
            "photoDataUrl": photo, "createdAt": when}


# Recorded 23:50 to 00:20 Japan time, across midnight / 日本時間 23:50〜翌 00:20 の記録
NIGHT_GPX = """<?xml version="1.0"?>
<gpx version="1.1" creator="t" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>NightWalk</name><trkseg>
<trkpt lat="43.060" lon="141.350"><time>2026-12-18T14:50:00Z</time></trkpt>
<trkpt lat="43.061" lon="141.351"><time>2026-12-18T15:20:00Z</time></trkpt>
</trkseg></trk></gpx>"""

PINS = [
    pin("early", "2026-12-14T00:00:00Z"),
    pin("owl", "2026-12-18T15:10:00Z"),       # 12/19 00:10, during the walk / 記録の途中
    pin("later", "2026-12-18T23:00:00Z"),     # 12/19 08:00, after it / 記録のあと
    pin("car", "2026-12-14T00:00:00Z", kind="parking", photo=None),
]


@pytest.fixture()
def page(server_url, tmp_path):  # noqa: F811
    (tmp_path / "pins.json").write_text(json.dumps({"pins": PINS}), encoding="utf-8")
    (tmp_path / "night.gpx").write_text(NIGHT_GPX, encoding="utf-8")
    with sync_playwright() as p:
        browser = p.chromium.launch()
        ctx = browser.new_context(
            viewport={"width": 390, "height": 844},
            timezone_id="Asia/Tokyo",
            geolocation={"latitude": 43.062, "longitude": 141.355},
            permissions=["geolocation"],
            service_workers="block",
        )
        pg = ctx.new_page()
        pg.errors = []
        pg.on("pageerror", lambda e: pg.errors.append(str(e)))
        pg.route("https://cyberjapandata.gsi.go.jp/**",
                 lambda r: r.fulfill(status=200, content_type="image/png", body=PNG))
        pg.goto(server_url, wait_until="networkidle")
        pg.set_input_files("#input-gpx", str(tmp_path / "night.gpx"))
        pg.wait_for_selector("#track-hud:not(.hidden)")
        pg.click("#btn-stop-track")
        pg.click('[data-tab="pins"]')
        pg.set_input_files("#input-import-json", str(tmp_path / "pins.json"))
        pg.wait_for_selector('[data-folder="2026-12-14"]')
        yield pg
        assert pg.errors == []
        browser.close()


def markers(pg):
    return pg.locator(".fa-pin-badge").count()


def routes(pg):
    return pg.locator("#map .leaflet-overlay-pane path.leaflet-interactive[stroke-width='3']").count()


def folder_eye(pg, key):
    pg.click(f'[data-folder="{key}"] [data-eye-folder]')


def item_eye(pg, key):
    pg.click(f'[data-eye-item="{key}"]')


def test_grouped_by_day(page):
    keys = page.locator(".fa-folder").evaluate_all("els => els.map(e => e.dataset.folder)")
    assert keys == ["2026-12-19", "2026-12-18", "2026-12-14", "places"]
    # Newest day and the places are open / いちばん新しい日と、いつも使う場所が開いている
    assert page.locator('[data-folder="2026-12-19"] [data-pin-id="later"]').count() == 1
    assert page.locator('[data-folder="places"] [data-pin-id="car"]').count() == 1
    assert page.locator('[data-pin-id="early"]').count() == 0
    # Past midnight, but during the walk: same folder as the walk / 日付をまたいでも軌跡と同じ日
    page.click('[data-folder="2026-12-18"] .fa-folder-toggle')
    assert page.locator('[data-folder="2026-12-18"] [data-pin-id="owl"]').count() == 1
    assert page.locator('[data-folder="2026-12-18"] [data-track-id]').count() == 1


def test_item_choice_survives_folder_toggle_and_reload(page):
    assert (markers(page), routes(page)) == (4, 1)
    page.click('[data-folder="2026-12-18"] .fa-folder-toggle')
    item_eye(page, "pin:owl")
    assert (markers(page), routes(page)) == (3, 1)
    folder_eye(page, "2026-12-18")
    assert (markers(page), routes(page)) == (3, 0)
    folder_eye(page, "2026-12-18")
    assert (markers(page), routes(page)) == (3, 1)  # owl is still hidden / owl は隠れたまま

    folder_eye(page, "2026-12-14")
    assert markers(page) == 2
    page.wait_for_timeout(200)
    page.reload(wait_until="networkidle")
    page.wait_for_selector(".fa-pin-badge")
    assert (markers(page), routes(page)) == (2, 1)

    page.click('[data-tab="pins"]')
    page.click("#btn-hide-all")
    assert (markers(page), routes(page)) == (0, 0)
    page.click("#btn-show-all")
    assert (markers(page), routes(page)) == (4, 1)


def test_hidden_pin_shows_while_open(page):
    item_eye(page, "pin:later")
    assert markers(page) == 3
    page.click('[data-pin-id="later"] .fa-list-main')
    assert markers(page) == 4
    page.click("#btn-close-pin-sheet")
    assert markers(page) == 3
    # "Show on map" from the big photo / 大きい写真の「地図で見る」
    page.click('[data-tab="pins"]')
    page.click('[data-pin-id="later"] img.fa-list-thumb')
    page.click("#btn-viewer-map")
    assert page.locator("#photo-viewer.hidden").count() == 1
    assert page.locator(".fa-sheet:not(.hidden)").count() == 0
    assert markers(page) == 4
    page.click('[data-tab="pins"]')
    assert markers(page) == 3


def test_guidance_keeps_what_it_uses(page):
    page.click('[data-folder="2026-12-18"] .fa-folder-toggle')
    page.click("[data-track-id] .fa-list-main")  # follow it / たどる
    page.click("#btn-return")                    # return to the parking pin / 駐車のピンへ帰る
    page.click('[data-tab="pins"]')
    page.click("#btn-hide-all")
    active = "#map .leaflet-overlay-pane path.leaflet-interactive[stroke-width='5']"
    assert markers(page) == 1
    assert page.locator(active).count() == 1
    page.click("#btn-close-pins-sheet")
    page.click("#btn-return-end")
    page.click("#btn-stop-track")
    assert markers(page) == 0
    assert page.locator(active).count() == 0
