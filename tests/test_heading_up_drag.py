"""
Heading-up drag tests: the map must follow the finger and never jump.
ヘディングアップ中のドラッグ：地図が指に付いて動き、途中で飛ばないことを確かめる
"""

import base64
import math

import pytest
from playwright.sync_api import sync_playwright

from test_field_atlas_pwa import server_url  # noqa: F401  (fixture)

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
)

# Screen position of a place, from the real (rotated) layout. A zero-size marker is measured by the browser.
# 地点の画面上の位置。大きさ 0 の目印を置き、ブラウザに実際の位置を測らせる
SCREEN_OF = """() => {
    const r = window.__probe.getElement().getBoundingClientRect();
    return [r.left, r.top];
}"""
PUT_PROBE = """() => {
    const m = window.__faMap;
    window.__probe = L.marker(m.getCenter(), {
        icon: L.divIcon({ className: "", iconSize: [0, 0], iconAnchor: [0, 0], html: "" }),
    }).addTo(m);
}"""


def turn(page, heading, times=40):
    page.evaluate(
        """([h, n]) => { for (let i = 0; i < n; i++) {
            const e = new Event("ondeviceorientationabsolute" in window ? "deviceorientationabsolute" : "deviceorientation");
            e.webkitCompassHeading = h;
            window.dispatchEvent(e);
        } }""",
        [heading, times],
    )


@pytest.fixture()
def page(server_url):  # noqa: F811
    with sync_playwright() as p:
        browser = p.chromium.launch()
        context = browser.new_context(
            viewport={"width": 390, "height": 844},
            has_touch=True,
            is_mobile=True,
            service_workers="block",
            geolocation={"latitude": 43.0620, "longitude": 141.3550},
            permissions=["geolocation"],
        )
        pg = context.new_page()
        pg.errors = []
        pg.on("pageerror", lambda e: pg.errors.append(str(e)))
        pg.route(
            "https://cyberjapandata.gsi.go.jp/**",
            lambda route: route.fulfill(status=200, content_type="image/png", body=PNG),
        )
        pg.goto(server_url, wait_until="networkidle")
        pg.wait_for_function("window.__faMap")
        pg.cdp = context.new_cdp_session(pg)
        yield pg
        assert pg.errors == []
        browser.close()


def touch(page, kind, *points):
    page.cdp.send(
        "Input.dispatchTouchEvent",
        {"type": kind, "touchPoints": [{"x": x, "y": y, "id": i} for i, (x, y) in enumerate(points)]},
    )


def heading_up(page, heading):
    page.click("#btn-heading-mode")
    page.wait_for_function("document.querySelector('.fa-map-viewport').classList.contains('heading-up')")
    turn(page, heading)
    page.wait_for_timeout(600)
    page.evaluate(PUT_PROBE)


@pytest.mark.parametrize("heading", [0, 90, 135, 180, 300])
def test_drag_follows_finger(page, heading):
    heading_up(page, heading)
    x0, y0 = page.evaluate(SCREEN_OF)
    touch(page, "touchStart", (200, 300))
    worst = 0
    for i in range(1, 11):
        touch(page, "touchMove", (200 + 8 * i, 300 + 12 * i))
        turn(page, heading + (i % 3), 1)  # the compass keeps reporting / 方角の更新は止まらない
        if i == 1:
            continue  # Chrome holds back the first small move / 最初の小さな動きは Chrome が届けない
        x, y = page.evaluate(SCREEN_OF)
        worst = max(worst, math.hypot(x - x0 - 8 * i, y - y0 - 12 * i))
    page.wait_for_timeout(250)  # hold still: no flick / 止めてから離す（はじかない）
    touch(page, "touchEnd")
    page.wait_for_timeout(300)
    turn(page, heading, 3)
    x, y = page.evaluate(SCREEN_OF)
    assert worst < 4, worst
    assert math.hypot(x - x0 - 80, y - y0 - 120) < 4, (x - x0, y - y0)


@pytest.mark.parametrize("heading", [90, 180, 300])
def test_light_flick_goes_where_flicked(page, heading):
    heading_up(page, heading)
    x0, y0 = page.evaluate(SCREEN_OF)
    touch(page, "touchStart", (200, 300))
    for i in range(1, 5):
        touch(page, "touchMove", (200, 300 + 10 * i))
        page.wait_for_timeout(12)
    touch(page, "touchEnd")
    for _ in range(12):
        page.wait_for_timeout(100)
        turn(page, heading, 1)
    x, y = page.evaluate(SCREEN_OF)
    print("flick", heading, round(x - x0), round(y - y0))
    assert abs(x - x0) < 5 and y - y0 >= 38, (x - x0, y - y0)


def test_long_press_position_and_pinch_when_rotated(page):
    heading_up(page, 120)
    # Drag first: the map stays at this angle / 動かした後も同じ角度のまま
    touch(page, "touchStart", (200, 300))
    touch(page, "touchMove", (230, 340))
    page.wait_for_timeout(250)
    touch(page, "touchEnd")
    page.wait_for_timeout(300)
    assert "rotate(-120" in page.evaluate("document.getElementById('map').style.transform")
    place = """([x, y]) => { const m = window.__faMap;
        window.__probe.setLatLng(m.mouseEventToLatLng({ clientX: x, clientY: y })); }"""
    page.evaluate(place, [120, 260])
    x, y = page.evaluate(SCREEN_OF)
    assert math.hypot(x - 120, y - 260) < 3, (x, y)

    # Pinch: the place between the fingers stays between the fingers / 指の間の地点は指の間に残る
    touch(page, "touchStart", (80, 260), (160, 260))
    for i in range(1, 9):
        touch(page, "touchMove", (80 - 4 * i, 260 + 5 * i), (160 + 4 * i, 260 + 5 * i))
    x, y = page.evaluate(SCREEN_OF)
    assert math.hypot(x - 120, y - 300) < 4, (x, y)
    touch(page, "touchEnd")


def test_buttons_restore_modes_after_drag(page):
    heading_up(page, 90)
    touch(page, "touchStart", (200, 300))
    touch(page, "touchMove", (230, 340))
    page.wait_for_timeout(250)
    touch(page, "touchEnd")
    page.click("#btn-gps")  # back to heading-up on the dot / 現在地に戻る
    turn(page, 200)
    page.wait_for_timeout(500)
    assert "rotate(-200" in page.evaluate("document.getElementById('map').style.transform")
    page.evaluate("window.__probe.setLatLng([43.0620, 141.3550])")
    box = page.evaluate("""() => { const r = document.querySelector(".fa-map-viewport").getBoundingClientRect();
        return [r.left + r.width / 2, r.top + r.height / 2]; }""")
    x, y = page.evaluate(SCREEN_OF)
    assert math.hypot(x - box[0], y - box[1]) < 3, (x, y, box)
    page.click("#btn-heading-mode")  # north-up / 北を上に
    page.wait_for_timeout(300)
    assert page.evaluate("document.getElementById('map').style.transform") == ""


def test_offline_rectangle_fits_screen_after_drag(page):
    heading_up(page, 60)
    touch(page, "touchStart", (200, 300))
    touch(page, "touchMove", (230, 340))
    page.wait_for_timeout(250)
    touch(page, "touchEnd")
    page.click('[data-tab="offline"]')
    page.wait_for_selector(".fa-rect-handle", state="attached")
    assert page.evaluate("document.getElementById('map').style.transform") == ""
    for r in page.evaluate("""() => [...document.querySelectorAll(".fa-rect-handle")].map((h) => {
            const r = h.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })"""):
        assert 0 <= r[0] <= 390 and 0 <= r[1] <= 844, r
